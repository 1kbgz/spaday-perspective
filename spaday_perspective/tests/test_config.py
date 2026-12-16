import json
import re
import subprocess
import sys
from copy import deepcopy
from pathlib import Path

import pytest
from spaday import field

from spaday_perspective import Alignment, EditMode, PerspectivePanel, Theme, validate_config

CASES = json.loads((Path(__file__).parent / "fixtures" / "config-validation.json").read_text())


@pytest.mark.parametrize("config", CASES["valid"])
def test_valid_config_is_not_modified(config):
    before = deepcopy(config)
    validate_config(config)
    PerspectivePanel(config=config).to_node()
    assert config == before


@pytest.mark.parametrize("config,path", CASES["invalid"])
def test_invalid_config_reports_its_path(config, path):
    with pytest.raises(ValueError, match=re.escape(path)):
        PerspectivePanel(config=config).to_node()


def test_perspective_owned_settings_pass_through():
    # the viewer and the plugin check these when they are applied, not Python
    for config in (
        {"tables": [{"name": "t", "index": [], "limit": -1}]},
        {
            "workspace": {
                "panels": {"t": {"table": "t", "plugin": "Nope", "theme": " ", "plugin_config": {"edit_mode": "wrong", "scroll_mode": True}}}
            }
        },
        {"workspace": {"panels": {"grid": {"table": "t", "columns": ["absent"], "filter": [["absent", "==", 1]]}}}},
    ):
        validate_config(config)
    PerspectivePanel(themes=["", "dark"]).to_node()


def test_enums_serialize_as_strings():
    panel = PerspectivePanel(
        themes=[Theme.PRO, Theme.PRO_DARK],
        config={
            "workspace": {
                "theme": Theme.PRO_DARK,
                "panels": {"t": {"table": "t", "plugin_config": {"edit_mode": EditMode.SELECT_REGION, "align": Alignment.CENTER}}},
            },
        },
    )
    node = panel.to_node()
    assert node["props"]["themes"]["List"] == [{"Str": "Pro"}, {"Str": "Pro Dark"}]
    assert node["props"]["config"]["Map"]["workspace"]["Map"]["theme"] == {"Str": "Pro Dark"}
    assert "SELECT_REGION" in json.dumps(node)
    assert '"center"' in json.dumps(node)


@pytest.mark.parametrize("name,value,instead", [("theme", "dark", "config.workspace.theme"), ("settings", False, "config.workspace.active")])
def test_removed_props_fail_naming_their_replacement(name, value, instead):
    for panel in (PerspectivePanel(**{name: value}), PerspectivePanel().bind(name, "state"), PerspectivePanel().compute(name, field("state"))):
        with pytest.raises(ValueError, match=f"{name} was removed; .*{instead}"):
            panel.to_node()


def test_fluent_prop_updates_are_validated():
    panel = PerspectivePanel(themes=["Company Dark"])
    panel.to_node()
    panel.prop("config", {"tables": "trades"})
    with pytest.raises(ValueError, match="config.tables"):
        panel.to_node()


def test_the_package_imports_and_passes_layouts_through_without_perspective():
    # the Pyodide example installs this package without perspective-python; the browser checks
    script = (
        "import sys; sys.modules['perspective'] = None\n"
        "from spaday_perspective import migrate_layout, validate_config\n"
        "validate_config({'workspace': {'panels': []}})\n"
        "assert migrate_layout({'viewers': {}}) == {'viewers': {}}\n"
    )
    subprocess.run([sys.executable, "-I", "-c", script], check=True, cwd=Path(__file__).parents[2])


def test_wrapper_checks_still_run_in_process_without_perspective(monkeypatch):
    # the subprocess above proves the import; this one covers what is left to check without the engine
    from spaday_perspective import config, workspace

    monkeypatch.setattr(config, "perspective", None)
    monkeypatch.setattr(workspace, "perspective", None)
    layout = {"viewers": {}}
    assert workspace.migrate_workspace(layout) == (layout, [])
    assert workspace.migrate_workspace(layout)[0] is not layout
    # a panel only the engine would reject passes, and the workspace is not migrated
    validate_config({"workspace": {"panels": []}})
    with pytest.raises(ValueError, match="config.workspace: expected object"):
        validate_config({"workspace": []})


def test_themes_must_be_a_list():
    with pytest.raises(ValueError, match="themes: expected array"):
        PerspectivePanel(themes="Pro Dark").to_node()
