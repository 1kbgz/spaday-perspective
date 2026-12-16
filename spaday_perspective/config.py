"""Validation of the wrapper's own configuration, and string enums for Perspective settings.

Everything Perspective owns is left to Perspective: a panel's viewer configuration is checked by
the viewer's ``restore`` and a table's ``index``/``limit`` by the engine. A Datagrid ``plugin_config``
is checked in the browser against the plugin's own settings schema when it is applied.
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
    LIGHT = "light"
    DARK = "dark"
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


def _check(value, kind, path):
    valid = {
        "object": lambda: isinstance(value, dict),
        "array": lambda: isinstance(value, list),
        "boolean": lambda: type(value) is bool,
        "string": lambda: isinstance(value, str) and bool(value.strip()),
    }[kind]()
    if not valid:
        raise ValueError(f"{path}: expected {kind}")


def _panels(value, path):
    """A mapping of panel configurations keyed by table name, each checked as the panel it opens as."""
    _check(value, "object", path)
    for name, panel in value.items():
        _check(panel, "object", f"{path}.{name}")
        if perspective is None:
            continue
        try:
            perspective.validate("panel", {**panel, "table": name})
        except perspective.PerspectiveError as error:
            raise ValueError(f"{path}.{name}: {error}") from error


def _aliases(value, canonical, legacy, path):
    if canonical in value and legacy in value and value[canonical] != value[legacy]:
        raise ValueError(f"{path}.{canonical}: conflicts with {path}.{legacy}")


def _workspace(value, path):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError as error:
            raise ValueError(f"{path}: invalid JSON") from error
    _check(value, "object", path)
    for section in ("retained_panel_configs_by_table", "closed_channels"):
        if value.get(section) is not None:
            _panels(value[section], f"{path}.{section}")
    _aliases(value, "retained_panel_configs_by_table", "closed_channels", path)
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

    Raises ValueError with the offending path. Panel configurations, table options, plugin
    settings and filter expressions are validated by Perspective when they are applied.
    """
    _check(config, "object", "config")
    for key in ("local", "wait_for_table", "restore_selected_tabs_only", "single_tab"):
        if key in config:
            _check(config[key], "boolean", f"config.{key}")
    if config.get("ws_url") is not None:
        _check(config["ws_url"], "string", "config.ws_url")
    if config.get("ws_name") is not None:
        _check(config["ws_name"], "string", "config.ws_name")
        if config["ws_name"] == "local":
            raise ValueError("config.ws_name: local is the page's own worker")
    if "default_architecture" in config and config["default_architecture"] not in ("server", "client-server"):
        raise ValueError("config.default_architecture: expected server or client-server")
    if "tables" in config:
        _check(config["tables"], "array", "config.tables")
        names = set()
        for i, table in enumerate(config["tables"]):
            path = f"config.tables[{i}]"
            if not isinstance(table, str):
                _check(table, "object", path)
            name = table if isinstance(table, str) else table.get("name")
            _check(name, "string", path if isinstance(table, str) else f"{path}.name")
            if name in names:
                raise ValueError(f"{path}: duplicate table name {name!r}")
            names.add(name)
            if isinstance(table, str):
                continue
            if "ws_url" in table:
                _check(table["ws_url"], "string", f"{path}.ws_url")
            if "architecture" in table and table["architecture"] not in ("server", "client-server"):
                raise ValueError(f"{path}.architecture: expected server or client-server")
    for key in ("workspace", "layout"):
        if config.get(key) is not None:
            _workspace(config[key], f"config.{key}")
    for key in ("panel_defaults", "channels"):
        if key in config:
            _panels(config[key], f"config.{key}")
    _aliases(config, "workspace", "layout", "config")
    _aliases(config, "panel_defaults", "channels", "config")
    _aliases(config, "restore_selected_tabs_only", "single_tab", "config")
