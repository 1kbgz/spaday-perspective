"""Validation of the wrapper's own configuration, and string enums for Perspective settings.

Everything Perspective owns is left to Perspective: ``workspace`` is checked by its ``migrate``, and a
table's ``index``/``limit`` and a panel's ``plugin_config`` in the browser when they are applied.
"""

import json
import warnings
from enum import StrEnum

from .workspace import describe_notice, migrate_workspace, perspective


class EditMode(StrEnum):
    EDIT = "EDIT"
    READ_ONLY = "READ_ONLY"
    SELECT_ROW = "SELECT_ROW"
    SELECT_COLUMN = "SELECT_COLUMN"
    SELECT_REGION = "SELECT_REGION"
    SELECT_ROW_TREE = "SELECT_ROW_TREE"


class Theme(StrEnum):
    PRO = "Pro"
    PRO_LIGHT = "Pro Light"
    PRO_DARK = "Pro Dark"


class Alignment(StrEnum):
    TOP_LEFT = "top-left"
    TOP = "top"
    TOP_RIGHT = "top-right"
    LEFT = "left"
    CENTER = "center"
    RIGHT = "right"
    BOTTOM_LEFT = "bottom-left"
    BOTTOM = "bottom"
    BOTTOM_RIGHT = "bottom-right"


# Keys of earlier releases. Any other unknown key is ignored, so without this an old configuration
# would load an empty viewer and say nothing.
_REMOVED = {
    "ws_url": "name the connection in config.clients, as {'server': url}",
    "ws_name": "name the connection in config.clients, as {ws_name: url}",
    "layout": "use config.workspace",
    "panel_defaults": "configure each panel in config.workspace.panels",
    "channels": "configure each panel in config.workspace.panels",
    "restore_selected_tabs_only": "config.workspace names the panels to open",
    "single_tab": "config.workspace names the panels to open",
    "local": "call load(client) on the panel, with a worker from the bundle's `perspective`",
}


def _check(value, kind, path):
    valid = {
        "object": lambda: isinstance(value, dict),
        "array": lambda: isinstance(value, list),
        "boolean": lambda: type(value) is bool,
        "string": lambda: isinstance(value, str) and bool(value.strip()),
    }[kind]()
    if not valid:
        raise ValueError(f"{path}: expected {kind}")


def _workspace(value, path):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError as error:
            raise ValueError(f"{path}: invalid JSON") from error
    _check(value, "object", path)
    if perspective is None:
        return
    try:
        _, notices = migrate_workspace(value)
    except perspective.PerspectiveError as error:
        raise ValueError(f"{path}: {error}") from error
    for notice in notices:
        if notice["kind"] == "Dropped":
            raise ValueError(f"{path}{notice['pointer']}: {describe_notice(notice)}")
        warnings.warn(f"{path}{notice['pointer']}: {describe_notice(notice)}", stacklevel=3)


def validate_config(config):
    """Validate the wrapper's own settings without changing the input.

    Raises ValueError with the offending path. Table options, plugin settings and filter expressions
    are validated by Perspective when they are applied.
    """
    _check(config, "object", "config")
    for key, instead in _REMOVED.items():
        if key in config:
            raise ValueError(f"config.{key}: was removed; {instead}")
    if "wait_for_table" in config:
        _check(config["wait_for_table"], "boolean", "config.wait_for_table")
    clients = config.get("clients") or {}
    if config.get("clients") is not None:
        _check(clients, "object", "config.clients")
    for name, url in clients.items():
        _check(url, "string", f"config.clients.{name}")
    if "default_architecture" in config and config["default_architecture"] not in ("server", "client-server"):
        raise ValueError("config.default_architecture: expected server or client-server")
    if "tables" in config:
        _check(config["tables"], "array", "config.tables")
        for i, table in enumerate(config["tables"]):
            path = f"config.tables[{i}]"
            if isinstance(table, str):
                _check(table, "string", path)
                continue
            _check(table, "object", path)
            _check(table.get("name"), "string", f"{path}.name")
            if "client" in table and table["client"] not in clients:
                raise ValueError(f"{path}.client: expected one of config.clients")
            if "architecture" in table and table["architecture"] not in ("server", "client-server"):
                raise ValueError(f"{path}.architecture: expected server or client-server")
    if config.get("workspace") is not None:
        _workspace(config["workspace"], "config.workspace")
