# -*- coding: utf-8 -*-
"""Server-side Cinema Director System (ModSDK ServerSystem).

Executes world-authoritative timed Cues (time, weather, command, event,
scene_snapshot, scene_restore) and relays client control messages cleanly.

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

import re

from ..common.protocol import (
    CLIENT_SYSTEM_NAME,
    EVENT_CLIENT_STATUS,
    EVENT_CONTROL_CLIENT,
    EVENT_CUE_RESULT,
    EVENT_FOLLOW_PLAYER_POS,
    EVENT_FOLLOW_PLAYER_RESTORE,
    EVENT_FOLLOW_PLAYER_START,
    EVENT_RUN_CUE,
    EVENT_SCENE_RESTORE,
    EVENT_SCENE_SNAPSHOT,
    EVENT_WARMUP_CLEAR,
    EVENT_WARMUP_PREPARE,
    MOD_NAME,
    SERVER_SYSTEM_NAME,
    STRING_TYPES,
    WARMUP_AREA_KEY,
    WARMUP_DEFAULT_MARGIN,
    WARMUP_DEFAULT_MAX_SPAN,
    clamp,
    compute_shot_bbox,
    parse_json_arg,
    parse_vec3,
    to_float,
    validate_cue,
)

try:
    import mod.server.extraServerApi as serverApi
    _ServerSystemBase = serverApi.GetServerSystemCls()
except Exception:
    serverApi = None
    _ServerSystemBase = object

_INSTANCE = None

_TIME_PRESETS = {
    "sunrise": 23000,
    "dawn": 23000,
    "day": 1000,
    "morning": 1000,
    "noon": 6000,
    "midday": 6000,
    "afternoon": 9000,
    "sunset": 12000,
    "dusk": 12500,
    "night": 13000,
    "midnight": 18000,
}


def get_server_instance():
    """Return active CinemaDirectorServer instance if initialized."""
    global _INSTANCE
    if _INSTANCE is not None:
        return _INSTANCE
    if serverApi is not None:
        try:
            sys_obj = serverApi.GetSystem(MOD_NAME, SERVER_SYSTEM_NAME)
            if sys_obj is not None:
                _INSTANCE = sys_obj
                return sys_obj
        except Exception:
            pass
    return None


class _ModSdkServerAdapter(object):
    """Defensive wrapper around NetEase ModSDK server time/weather/command APIs."""

    def __init__(self, api=None):
        self._api = api if api is not None else serverApi

    def _comp_factory(self):
        if self._api is None:
            return None
        return self._api.GetEngineCompFactory()

    def _level_id(self):
        if self._api is None:
            return None
        return self._api.GetLevelId()

    def get_player_list(self):
        if self._api is None:
            return []
        try:
            plist = self._api.GetPlayerList()
            return list(plist) if plist else []
        except Exception:
            return []

    def get_time(self):
        cf = self._comp_factory()
        if cf is None:
            return None
        try:
            comp = cf.CreateTime(self._level_id())
            if hasattr(comp, "GetTime"):
                return int(comp.GetTime())
        except Exception:
            pass
        return None

    def set_time(self, ticks, time_of_day=False):
        cf = self._comp_factory()
        if cf is None:
            return False
        try:
            comp = cf.CreateTime(self._level_id())
            if time_of_day and hasattr(comp, "SetTimeOfDay"):
                return bool(comp.SetTimeOfDay(int(ticks)))
            if hasattr(comp, "SetTime"):
                return bool(comp.SetTime(int(ticks)))
            if hasattr(comp, "SetTimeOfDay"):
                return bool(comp.SetTimeOfDay(int(ticks)))
        except Exception:
            pass
        return False

    def get_weather(self):
        cf = self._comp_factory()
        if cf is None:
            return {"raining": False, "thunder": False}
        raining = False
        thunder = False
        try:
            comp = cf.CreateWeather(self._level_id())
            if hasattr(comp, "IsRaining"):
                raining = bool(comp.IsRaining())
            if hasattr(comp, "IsThunder"):
                thunder = bool(comp.IsThunder())
        except Exception:
            pass
        return {"raining": raining, "thunder": thunder}

    def set_weather(self, state, level=1.0, duration=6000):
        cf = self._comp_factory()
        if cf is None:
            return False
        norm = str(state).strip().lower()
        lvl = clamp(float(level), 0.0, 1.0)
        dur = max(1, int(duration))
        try:
            comp = cf.CreateWeather(self._level_id())
            if norm in ("clear", "sun", "sunny"):
                if hasattr(comp, "SetThunder"):
                    comp.SetThunder(0.0, dur)
                if hasattr(comp, "SetRaining"):
                    comp.SetRaining(0.0, dur)
                return True
            if norm in ("rain", "raining"):
                if hasattr(comp, "SetThunder"):
                    comp.SetThunder(0.0, dur)
                if hasattr(comp, "SetRaining"):
                    comp.SetRaining(lvl if lvl > 0.0 else 1.0, dur)
                return True
            if norm in ("thunder", "storm", "lightning"):
                if hasattr(comp, "SetRaining"):
                    comp.SetRaining(lvl if lvl > 0.0 else 1.0, dur)
                if hasattr(comp, "SetThunder"):
                    comp.SetThunder(lvl if lvl > 0.0 else 1.0, dur)
                return True
        except Exception:
            pass
        return False

    def run_command(self, cmd, player_id=None, show_output=False):
        cf = self._comp_factory()
        if cf is None:
            return False
        text = str(cmd).strip()
        if not text:
            return False
        try:
            comp = cf.CreateCommand(self._level_id())
            if player_id is None:
                players = self.get_player_list()
                if players:
                    player_id = players[0]
            return bool(comp.SetCommand(text, player_id, bool(show_output)))
        except Exception:
            pass
        return False

    def snapshot_players(self):
        cf = self._comp_factory()
        if cf is None:
            return {}
        out = {}
        for pid in self.get_player_list():
            try:
                pos_comp = cf.CreatePos(pid)
                pos = None
                if hasattr(pos_comp, "GetFootPos"):
                    pos = pos_comp.GetFootPos()
                if pos is None:
                    eye_pos = pos_comp.GetPos()
                    if eye_pos is not None:
                        pos = (float(eye_pos[0]), float(eye_pos[1]) - 1.62, float(eye_pos[2]))
                rot = cf.CreateRot(pid).GetRot()
                out[pid] = {
                    "pos": [float(pos[0]), float(pos[1]), float(pos[2])] if pos else None,
                    "rot": [float(rot[0]), float(rot[1])] if rot else None,
                }
            except Exception:
                pass
        return out

    def restore_players(self, snapshot_map):
        cf = self._comp_factory()
        if cf is None or not isinstance(snapshot_map, dict):
            return False
        restored = 0
        for pid, info in snapshot_map.items():
            if not isinstance(info, dict):
                continue
            try:
                if info.get("pos") is not None:
                    p = info["pos"]
                    cf.CreatePos(pid).SetPos((float(p[0]), float(p[1]), float(p[2])))
                if info.get("rot") is not None:
                    r = info["rot"]
                    cf.CreateRot(pid).SetRot((float(r[0]), float(r[1])))
                restored += 1
            except Exception:
                pass
        return restored > 0

    def set_player_pos(self, player_id, pos):
        cf = self._comp_factory()
        if cf is None or not player_id or pos is None:
            return False
        try:
            cf.CreatePos(player_id).SetPos((float(pos[0]), float(pos[1]), float(pos[2])))
            return True
        except Exception:
            return False

    def get_player_dimension(self, player_id):
        cf = self._comp_factory()
        if cf is None or not player_id:
            return 0
        try:
            if hasattr(cf, "CreateDimension"):
                dim = cf.CreateDimension(player_id).GetEntityDimensionId()
                if dim is not None:
                    return int(dim)
        except Exception:
            pass
        return 0

    def _chunk_source_comp(self):
        cf = self._comp_factory()
        if cf is None or not hasattr(cf, "CreateChunkSource"):
            return None
        try:
            return cf.CreateChunkSource(self._level_id())
        except Exception:
            return None

    def set_add_area(self, key, dimension_id, min_pos, max_pos):
        """Register a temporary ticking area, deleting any existing key first."""
        comp = self._chunk_source_comp()
        if comp is None:
            return False
        min_t = (int(min_pos[0]), int(min_pos[1]), int(min_pos[2]))
        max_t = (
            max(min_t[0], int(max_pos[0])),
            max(min_t[1], int(max_pos[1])),
            max(min_t[2], int(max_pos[2])),
        )
        try:
            if hasattr(comp, "DeleteArea"):
                comp.DeleteArea(str(key))
        except Exception:
            pass
        try:
            if hasattr(comp, "SetAddArea"):
                return bool(comp.SetAddArea(str(key), int(dimension_id), min_t, max_t))
        except Exception:
            pass
        return False

    def delete_area(self, key):
        comp = self._chunk_source_comp()
        if comp is None:
            return False
        try:
            if hasattr(comp, "DeleteArea"):
                return bool(comp.DeleteArea(str(key)))
        except Exception:
            pass
        return False

    def get_all_area_keys(self):
        comp = self._chunk_source_comp()
        if comp is None:
            return []
        try:
            if hasattr(comp, "GetAllAreaKeys"):
                keys = comp.GetAllAreaKeys()
                return list(keys) if keys else []
        except Exception:
            pass
        return []

    def check_chunk_state(self, dimension_id, pos):
        comp = self._chunk_source_comp()
        if comp is None:
            return False
        try:
            if hasattr(comp, "CheckChunkState"):
                return bool(comp.CheckChunkState(int(dimension_id), (int(pos[0]), int(pos[1]), int(pos[2]))))
        except Exception:
            pass
        return False

    def do_task_on_chunk_async(self, dimension_id, min_pos, max_pos, callback):
        """Trigger async chunk load across [min_pos, max_pos] padded for exclusive upper bound."""
        comp = self._chunk_source_comp()
        if comp is None or not hasattr(comp, "DoTaskOnChunkAsync"):
            return False
        # Pad by (-16, 0, -16) / (+16, 64, +16) because ModSDK iterates
        # xrange(minx >> 4, maxx >> 4) with an exclusive upper bound.
        min_y = min(318, max(-64, int(min_pos[1])))
        max_y = min(319, max(min_y + 1, int(max_pos[1]) + 64))
        pmin = (int(min_pos[0]) - 16, min_y, int(min_pos[2]) - 16)
        pmax = (int(max_pos[0]) + 16, max_y, int(max_pos[2]) + 16)
        try:
            return bool(comp.DoTaskOnChunkAsync(int(dimension_id), pmin, pmax, callback))
        except Exception:
            return False


_SAFE_IDENT_RE = re.compile(r"^[A-Za-z0-9_.:-]+$")
_MAX_IDENT_LEN = 128


def _is_safe_ident(val):
    if not isinstance(val, STRING_TYPES):
        return False
    s = val.strip()
    return 0 < len(s) <= _MAX_IDENT_LEN and bool(_SAFE_IDENT_RE.match(s))


def _fmt_coord(v):
    return "%.2f" % to_float(v, 0.0, "coord")


class CinemaServerCueExecutor(object):
    """Pure server cue executor & scene snapshot manager (unit-testable)."""

    def __init__(self, adapter=None, event_broadcaster=None):
        self.adapter = adapter if adapter is not None else _ModSdkServerAdapter()
        self._event_broadcaster = event_broadcaster
        self.scene_snapshot = None
        self.executed_cues = []
        self.warmup_area_active = False
        self.warmup_chunks_ready = False
        self.warmup_last_bbox = None
        self._warmup_saved_players = {}

    def prepare_warmup_area(
        self,
        bbox_or_shot,
        player_id=None,
        dimension=None,
        hop_player=True,
        margin=WARMUP_DEFAULT_MARGIN,
        max_span=WARMUP_DEFAULT_MAX_SPAN,
    ):
        """Register temporary ticking area & async chunk load, optionally hopping player."""
        if isinstance(bbox_or_shot, dict) and "min" in bbox_or_shot and "max" in bbox_or_shot:
            bbox = {
                "min": [int(bbox_or_shot["min"][0]), int(bbox_or_shot["min"][1]), int(bbox_or_shot["min"][2])],
                "max": [int(bbox_or_shot["max"][0]), int(bbox_or_shot["max"][1]), int(bbox_or_shot["max"][2])],
                "center": list(bbox_or_shot.get("center", [
                    0.5 * (bbox_or_shot["min"][0] + bbox_or_shot["max"][0]),
                    0.5 * (bbox_or_shot["min"][1] + bbox_or_shot["max"][1]),
                    0.5 * (bbox_or_shot["min"][2] + bbox_or_shot["max"][2]),
                ])),
            }
        else:
            bbox = compute_shot_bbox(bbox_or_shot, margin=margin, max_span=max_span)

        target_pid = player_id
        if not target_pid:
            players = self.adapter.get_player_list()
            target_pid = players[0] if players else None

        if dimension is not None:
            dim_id = int(dimension)
        elif target_pid:
            dim_id = self.adapter.get_player_dimension(target_pid)
        else:
            dim_id = 0

        self.warmup_chunks_ready = False
        area_ok = self.adapter.set_add_area(WARMUP_AREA_KEY, dim_id, bbox["min"], bbox["max"])

        def _on_chunks_ready(data):
            if isinstance(data, dict) and data.get("code") == 1:
                self.warmup_chunks_ready = True

        async_ok = self.adapter.do_task_on_chunk_async(dim_id, bbox["min"], bbox["max"], _on_chunks_ready)

        player_hopped = False
        if hop_player and target_pid:
            if target_pid not in self._warmup_saved_players:
                snap = self.adapter.snapshot_players()
                if target_pid in snap:
                    self._warmup_saved_players[target_pid] = snap[target_pid]
            player_hopped = self.adapter.set_player_pos(target_pid, bbox["center"])

        self.warmup_area_active = bool(area_ok)
        self.warmup_last_bbox = bbox
        return {
            "area_key": WARMUP_AREA_KEY,
            "dimension": dim_id,
            "bbox": bbox,
            "area_added": bool(area_ok),
            "async_queued": bool(async_ok),
            "chunks_ready": bool(self.warmup_chunks_ready),
            "player_hopped": bool(player_hopped),
        }

    def clear_warmup_areas(self, restore_players=True):
        """Delete temporary warmup ticking area and restore any hopped players."""
        deleted = self.adapter.delete_area(WARMUP_AREA_KEY)
        players_restored = False
        if restore_players and self._warmup_saved_players:
            saved = dict(self._warmup_saved_players)
            self._warmup_saved_players.clear()
            players_restored = self.adapter.restore_players(saved)
        self.warmup_area_active = False
        self.warmup_chunks_ready = False
        return {
            "area_key": WARMUP_AREA_KEY,
            "deleted": bool(deleted),
            "players_restored": bool(players_restored),
        }

    def snapshot_scene(self):
        """Capture current world time, weather, and player transforms."""
        snap = {
            "time": self.adapter.get_time(),
            "weather": self.adapter.get_weather(),
            "players": self.adapter.snapshot_players(),
        }
        self.scene_snapshot = snap
        return snap

    def restore_scene(self, restore_players=False):
        """Restore previously captured scene snapshot."""
        if self.scene_snapshot is None:
            return {"restored": False, "reason": "No scene snapshot captured"}

        snap = self.scene_snapshot
        if snap.get("time") is not None:
            self.adapter.set_time(snap["time"], time_of_day=False)

        weather = snap.get("weather") or {}
        if weather.get("thunder"):
            self.adapter.set_weather("thunder", 1.0, 6000)
        elif weather.get("raining"):
            self.adapter.set_weather("rain", 1.0, 6000)
        else:
            self.adapter.set_weather("clear", 0.0, 6000)

        players_restored = False
        if restore_players and snap.get("players"):
            players_restored = self.adapter.restore_players(snap["players"])

        return {
            "restored": True,
            "time": snap.get("time"),
            "weather": weather,
            "players_restored": players_restored,
        }

    def execute_cue(self, cue_input, player_id=None):
        """Validate and execute a single server-side Cue."""
        raw = parse_json_arg(cue_input)
        cue = validate_cue(raw, 0)
        ctype = cue["type"]
        payload = cue["payload"]

        result = {
            "id": cue["id"],
            "type": ctype,
            "t": cue["t"],
            "handled_by": "server",
            "ok": False,
        }

        if ctype == "time":
            raw_time = payload.get("timeOfDay", payload.get("time", payload.get("value", payload.get("preset"))))
            use_tod = "timeOfDay" in payload
            if isinstance(raw_time, STRING_TYPES):
                key = raw_time.strip().lower()
                if key in _TIME_PRESETS:
                    ticks = _TIME_PRESETS[key]
                    use_tod = True
                else:
                    ticks = int(to_float(raw_time, 1000.0, "time"))
            else:
                ticks = int(to_float(raw_time, 1000.0, "time"))
            result["ok"] = self.adapter.set_time(ticks, time_of_day=use_tod)
            result["ticks"] = ticks

        elif ctype == "weather":
            state = payload.get("weather", payload.get("state", payload.get("value", "clear")))
            level = to_float(payload.get("level", 1.0), 1.0, "weather.level")
            duration = int(to_float(payload.get("duration", 6000), 6000.0, "weather.duration"))
            result["ok"] = self.adapter.set_weather(state, level=level, duration=duration)
            result["weather"] = str(state)

        elif ctype == "command":
            cmd = payload.get("command", payload.get("cmd", ""))
            show_output = bool(payload.get("showOutput", False))
            target_pid = payload.get("playerId", player_id)
            result["ok"] = self.adapter.run_command(cmd, player_id=target_pid, show_output=show_output)
            result["command"] = str(cmd)

        elif ctype == "scene_snapshot":
            snap = self.snapshot_scene()
            result["ok"] = True
            result["snapshot"] = snap

        elif ctype == "scene_restore":
            restore_players = bool(payload.get("restorePlayers", False))
            res = self.restore_scene(restore_players=restore_players)
            result["ok"] = bool(res.get("restored", False))
            result["detail"] = res

        elif ctype == "sound":
            snd = payload.get("sound", payload.get("name", ""))
            if not _is_safe_ident(snd):
                result["ok"] = False
                result["error"] = "Invalid sound identifier"
            else:
                try:
                    vol = clamp(to_float(payload.get("volume", 1.0), 1.0, "sound.volume"), 0.0, 10.0)
                    pitch = clamp(to_float(payload.get("pitch", 1.0), 1.0, "sound.pitch"), 0.2, 4.0)
                    pos_raw = payload.get("pos")
                    default_min_vol = 0.0 if pos_raw is not None else clamp(vol, 0.0, 1.0)
                    min_vol = clamp(to_float(payload.get("minVolume", default_min_vol), default_min_vol, "sound.minVolume"), 0.0, 1.0)
                    if pos_raw is not None:
                        pos = parse_vec3(pos_raw, field_name="sound.pos")
                        coord_str = "%s %s %s" % (_fmt_coord(pos[0]), _fmt_coord(pos[1]), _fmt_coord(pos[2]))
                        cmd = "playsound %s @a %s %.2f %.2f %.2f" % (snd.strip(), coord_str, vol, pitch, min_vol)
                    else:
                        # Execute at each player's own coordinates so server-console playsound is always audible
                        cmd = "execute as @a at @s run playsound %s @s ~ ~ ~ %.2f %.2f %.2f" % (
                            snd.strip(),
                            vol,
                            pitch,
                            min_vol,
                        )
                    result["ok"] = self.adapter.run_command(cmd, player_id=payload.get("playerId", player_id), show_output=False)
                    result["command"] = cmd
                except Exception as exc:
                    result["ok"] = False
                    result["error"] = str(exc)

        elif ctype == "block_anim":
            target_pid = payload.get("playerId", player_id)
            placed = 0
            sound_played = False
            struct_name = payload.get("structureName", payload.get("structure"))
            if _is_safe_ident(struct_name) and payload.get("origin") is not None:
                try:
                    origin = parse_vec3(payload.get("origin"), field_name="block_anim.origin")
                    cmd = "structure load %s %d %d %d" % (
                        struct_name.strip(),
                        int(round(origin[0])),
                        int(round(origin[1])),
                        int(round(origin[2])),
                    )
                    if self.adapter.run_command(cmd, player_id=target_pid, show_output=False):
                        placed += 1
                except Exception:
                    pass
            blocks = payload.get("blocks")
            if isinstance(blocks, list):
                for blk in blocks[:64]:
                    if not isinstance(blk, dict):
                        continue
                    bname = blk.get("name") or blk.get("block") or ""
                    if not _is_safe_ident(bname) or blk.get("pos") is None:
                        continue
                    try:
                        bpos = parse_vec3(blk.get("pos"), field_name="block_anim.block.pos")
                    except Exception:
                        continue
                    bx, by, bz = int(round(bpos[0])), int(round(bpos[1])), int(round(bpos[2]))
                    cmd = "setblock %d %d %d %s" % (bx, by, bz, bname.strip())
                    if self.adapter.run_command(cmd, player_id=target_pid, show_output=False):
                        placed += 1
                    ptcl = blk.get("particle") or payload.get("particle")
                    if _is_safe_ident(ptcl):
                        self.adapter.run_command(
                            "particle %s %.2f %.2f %.2f" % (ptcl.strip(), bx + 0.5, by + 0.5, bz + 0.5),
                            player_id=target_pid,
                            show_output=False,
                        )
            snd = payload.get("sound")
            if _is_safe_ident(snd):
                try:
                    svol = clamp(to_float(payload.get("volume", 0.9), 0.9, "block_anim.volume"), 0.0, 10.0)
                    spitch = clamp(to_float(payload.get("pitch", 1.0), 1.0, "block_anim.pitch"), 0.2, 4.0)
                    smin = clamp(to_float(payload.get("minVolume", svol), svol, "block_anim.minVolume"), 0.0, 1.0)
                    if self.adapter.run_command(
                        "execute as @a at @s run playsound %s @s ~ ~ ~ %.2f %.2f %.2f" % (snd.strip(), svol, spitch, smin),
                        player_id=target_pid,
                        show_output=False,
                    ):
                        sound_played = True
                except Exception:
                    pass
            result["ok"] = placed > 0 or sound_played or bool(payload.get("visualOnly", False))
            result["placed"] = placed
            result["sound_played"] = sound_played

        elif ctype == "event":
            if self._event_broadcaster is not None:
                self._event_broadcaster(payload)
            result["ok"] = True

        else:
            result["ok"] = False
            result["error"] = "Cue type %r is not handled on server" % (ctype,)

        self.executed_cues.append(result)
        return result


class CinemaDirectorServer(_ServerSystemBase):
    """NetEase ModSDK ServerSystem for NEMC Cinema Director."""

    def __init__(self, namespace, systemName):
        global _INSTANCE
        if _ServerSystemBase is not object:
            _ServerSystemBase.__init__(self, namespace, systemName)
        _INSTANCE = self

        self.last_client_status = None
        self._follow_saved_players = {}
        self.executor = CinemaServerCueExecutor(
            adapter=_ModSdkServerAdapter(serverApi),
            event_broadcaster=self._broadcast_custom_event,
        )
        self._register_events()

    def _register_events(self):
        if serverApi is None:
            return
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_RUN_CUE, self, self._on_client_run_cue)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_SCENE_SNAPSHOT, self, self._on_client_snapshot)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_SCENE_RESTORE, self, self._on_client_restore)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_CLIENT_STATUS, self, self._on_client_status)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_FOLLOW_PLAYER_START, self, self._on_follow_start)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_FOLLOW_PLAYER_POS, self, self._on_follow_pos)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_FOLLOW_PLAYER_RESTORE, self, self._on_follow_restore)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_WARMUP_PREPARE, self, self._on_warmup_prepare)
        self.ListenForEvent(MOD_NAME, CLIENT_SYSTEM_NAME, EVENT_WARMUP_CLEAR, self, self._on_warmup_clear)

    def _broadcast_custom_event(self, payload):
        try:
            event_name = str(payload.get("name", "CinemaCustomCue"))
            event_data = payload.get("data", payload)
            data_dict = event_data if isinstance(event_data, dict) else {"value": event_data}
            self.BroadcastEvent(event_name, data_dict)
            self.BroadcastToAllClient(event_name, data_dict)
        except Exception:
            pass

    def _on_client_run_cue(self, args):
        if not isinstance(args, dict):
            return
        cue = args.get("cue", args)
        player_id = args.get("__id__")
        try:
            res = self.executor.execute_cue(cue, player_id=player_id)
            if player_id:
                self.NotifyToClient(player_id, EVENT_CUE_RESULT, res)
        except Exception:
            pass

    def _on_client_snapshot(self, args):
        try:
            self.executor.snapshot_scene()
        except Exception:
            pass

    def _on_client_restore(self, args):
        restore_players = bool(args.get("restorePlayers", False)) if isinstance(args, dict) else False
        try:
            self.executor.restore_scene(restore_players=restore_players)
        except Exception:
            pass

    def _on_client_status(self, args):
        if isinstance(args, dict) and "status" in args:
            self.last_client_status = args["status"]

    def _on_follow_start(self, args):
        if not isinstance(args, dict):
            return
        pid = args.get("__id__")
        if not pid:
            players = self.executor.adapter.get_player_list()
            pid = players[0] if players else None
        if not pid:
            return
        if pid not in self._follow_saved_players:
            snap = self.executor.adapter.snapshot_players()
            if pid in snap:
                self._follow_saved_players[pid] = snap[pid]
        # Immediately align player position with initial camera pose at t=0 so 3D audio & chunks stay centered
        pos = args.get("pos")
        if isinstance(pos, (list, tuple)) and len(pos) == 3:
            try:
                cf = self.executor.adapter._comp_factory()
                if cf is not None:
                    cf.CreatePos(pid).SetPos((float(pos[0]), float(pos[1]), float(pos[2])))
            except Exception:
                pass

    def _on_follow_pos(self, args):
        if not isinstance(args, dict):
            return
        pos = args.get("pos")
        if not isinstance(pos, (list, tuple)) or len(pos) != 3:
            return
        pid = args.get("__id__")
        if not pid:
            players = self.executor.adapter.get_player_list()
            pid = players[0] if players else None
        if not pid:
            return
        try:
            cf = self.executor.adapter._comp_factory()
            if cf is not None:
                cf.CreatePos(pid).SetPos((float(pos[0]), float(pos[1]), float(pos[2])))
        except Exception:
            pass

    def _on_follow_restore(self, args):
        if not isinstance(args, dict):
            return
        pid = args.get("__id__")
        if pid and pid in self._follow_saved_players:
            saved = {pid: self._follow_saved_players.pop(pid)}
            self.executor.adapter.restore_players(saved)
        elif self._follow_saved_players:
            saved = dict(self._follow_saved_players)
            self._follow_saved_players.clear()
            self.executor.adapter.restore_players(saved)

    def _on_warmup_prepare(self, args):
        if not isinstance(args, dict):
            return
        pid = args.get("__id__")
        bbox = args.get("bbox")
        if bbox is None:
            return
        try:
            self.executor.prepare_warmup_area(
                bbox,
                player_id=pid,
                dimension=args.get("dimension"),
                hop_player=bool(args.get("hopPlayer", True)),
            )
        except Exception:
            pass

    def _on_warmup_clear(self, args):
        restore_players = True if not isinstance(args, dict) else bool(args.get("restorePlayers", True))
        try:
            self.executor.clear_warmup_areas(restore_players=restore_players)
        except Exception:
            pass

    def relay_control_to_client(self, action, payload=None):
        """Broadcast a control command from server side to all clients."""
        try:
            self.BroadcastToAllClient(EVENT_CONTROL_CLIENT, {
                "action": str(action),
                "payload": payload,
            })
            return True
        except Exception:
            return False

    def get_server_status(self):
        return {
            "server_ready": True,
            "has_scene_snapshot": self.executor.scene_snapshot is not None,
            "executed_cue_count": len(self.executor.executed_cues),
            "warmup_area_active": bool(self.executor.warmup_area_active),
            "warmup_chunks_ready": bool(self.executor.warmup_chunks_ready),
            "last_client_status": self.last_client_status,
        }

    def Destroy(self):
        global _INSTANCE
        try:
            self.executor.clear_warmup_areas(restore_players=True)
        except Exception:
            pass
        try:
            if self._follow_saved_players:
                saved = dict(self._follow_saved_players)
                self._follow_saved_players.clear()
                self.executor.adapter.restore_players(saved)
        except Exception:
            pass
        try:
            self.UnListenAllEvents()
        except Exception:
            pass
        if _INSTANCE is self:
            _INSTANCE = None
