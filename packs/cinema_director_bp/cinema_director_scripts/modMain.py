# -*- coding: utf-8 -*-
"""ModSDK entrypoint for NEMC Cinema Director Behavior Pack.

Registers CinemaDirectorServer and CinemaDirectorClient systems.
Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

from mod.common.mod import Mod

from .common.protocol import (
    CLIENT_SYSTEM_NAME,
    MOD_NAME,
    MOD_VERSION,
    SERVER_SYSTEM_NAME,
)


def _pkg_prefix():
    pkg = __package__
    if pkg:
        return pkg
    return "cinema_director_scripts"


@Mod.Binding(name=MOD_NAME, version=MOD_VERSION)
class CinemaDirectorMod(object):
    """NEMC Cinema ephemeral director mod registration."""

    def __init__(self):
        pass

    @Mod.InitServer()
    def init_server(self):
        import mod.server.extraServerApi as serverApi
        cls_path = "%s.server.director_server.CinemaDirectorServer" % _pkg_prefix()
        serverApi.RegisterSystem(MOD_NAME, SERVER_SYSTEM_NAME, cls_path)

    @Mod.DestroyServer()
    def destroy_server(self):
        pass

    @Mod.InitClient()
    def init_client(self):
        import mod.client.extraClientApi as clientApi
        cls_path = "%s.client.director_client.CinemaDirectorClient" % _pkg_prefix()
        clientApi.RegisterSystem(MOD_NAME, CLIENT_SYSTEM_NAME, cls_path)

    @Mod.DestroyClient()
    def destroy_client(self):
        pass
