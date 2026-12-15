"""Perspective workspace layout migration, through Perspective's own ``perspective-migrate``."""

import json
import warnings
from copy import deepcopy
from typing import overload

try:
    import perspective
except ImportError:  # the Pyodide example installs this package without the engine
    perspective = None


def describe_notice(notice: dict) -> str:
    """One line for a migration notice, to follow the JSON pointer it concerns."""
    if notice["kind"] == "Dropped":
        return f"dropped by {notice['step']}, no current form for {json.dumps(notice['value'])}"
    # a newer patch of this minor passes through unmigrated
    if notice["kind"] == "NewerPatch":
        return f"written by Perspective {notice['version']}, newer than this release; not migrated"
    return f"{notice['reason']} ({notice['step']})"


def _unstamped(layout: dict) -> bool:
    """Whether a current-shape layout carries no ``version``, so was written by the installed release."""
    return "version" not in layout and not ("viewers" in layout and "panels" not in layout)


# Releases before 0.13 remembered closed panels in the workspaces they saved. Perspective does not
# know these keys, and nothing reads them any more.
_CLOSED_PANELS = ("retained_panel_configs_by_table", "closed_channels")


def migrate_workspace(layout: dict) -> tuple[dict, list[dict]]:
    """Upgrade a workspace mapping to the installed Perspective's schema."""
    value = deepcopy({key: value for key, value in layout.items() if key not in _CLOSED_PANELS})
    forgotten = [
        {
            "kind": "Approximated",
            "pointer": f"/{key}",
            "reason": "closed panels are no longer remembered",
            "step": "spaday-perspective 0.13",
        }
        for key in _CLOSED_PANELS
        if key in layout
    ]
    if perspective is None:
        return value, forgotten
    written_by = perspective.__version__ if _unstamped(layout) else None
    result = perspective.migrate("workspace", value, written_by)
    return result["value"], [*forgotten, *result["notices"]]


@overload
def migrate_layout(layout: dict) -> dict: ...


@overload
def migrate_layout(layout: str) -> str: ...


def migrate_layout(layout: dict | str) -> dict | str:
    """Upgrade a workspace layout without modifying the input.

    Accepts a mapping or JSON string and returns the same representation, upgraded by
    :func:`migrate_workspace`. What the upgrade dropped or approximated is issued as a warning rather
    than raised. Invalid JSON strings and values that are not mappings pass through unchanged.
    """
    if isinstance(layout, str):
        try:
            parsed = json.loads(layout)
        except ValueError:
            return layout
    else:
        parsed = layout
    if not isinstance(parsed, dict):
        return layout
    value, notices = migrate_workspace(parsed)
    for notice in notices:
        warnings.warn(f"layout{notice['pointer']}: {describe_notice(notice)}", stacklevel=2)
    return json.dumps(value) if isinstance(layout, str) else value
