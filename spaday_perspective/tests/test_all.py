import ast
import json
import re
from pathlib import Path

from spaday import generate
from spaday.bootstrap import bootstrap

from spaday_perspective import THEMES, PerspectivePanel, PerspectiveViewer, package


def test_perspective_viewer_preserves_the_panel_binding_and_canonical_config():
    assert PerspectiveViewer is PerspectivePanel
    config = {"workspace": {"panels": {}}, "panel_defaults": {"trades": {}}, "restore_selected_tabs_only": True}
    node = PerspectiveViewer(config=config).to_node()
    assert node["tag"] == "perspective-panel"
    assert set(node["props"]["config"]["Map"]) == set(config)


def test_perspective_panel_serializes_config_and_theme():
    node = PerspectivePanel(config={"ws_url": "/perspective", "layout": {"viewers": {}}}, theme="dark").to_node()
    assert node["tag"] == "perspective-panel"
    assert node["props"]["config"]["Map"]["ws_url"] == {"Str": "/perspective"}
    assert node["props"]["theme"] == {"Str": "dark"}


def test_perspective_panel_serializes_local_worker_mode():
    node = PerspectivePanel(config={"local": True, "tables": ["trades"]}).to_node()
    assert node["props"]["config"]["Map"]["local"] == {"Bool": True}


def test_set_command_schema_is_a_method_and_the_event_is_declared():
    assert PerspectivePanel.schema is not None
    assert "perspective-command" in PerspectivePanel.schema.events
    assert "command_schema" not in {prop.name for prop in PerspectivePanel.schema.props}
    manifest = json.loads((Path(__file__).parent.parent / "components.cem.json").read_text(encoding="utf-8"))
    assert "setCommandSchema" in {member["name"] for member in manifest["modules"][0]["declarations"][0]["members"]}


def test_copy_method_is_a_string_prop_with_a_snake_case_spelling():
    assert PerspectivePanel(copy_method="csv-selected").to_node()["props"]["copyMethod"] == {"Str": "csv-selected"}
    assert PerspectivePanel().to_node().get("props") is None
    assert PerspectivePanel.schema is not None
    prop = next(prop for prop in PerspectivePanel.schema.props if prop.name == "copyMethod")
    assert (prop.kind, prop.default) == ("string", "plugin")


def test_agent_and_config_default_methods_are_inherited_and_python_dispatchable():
    from spaday import Invoke, by_id, field, obj

    declaration = json.loads((Path(__file__).parent.parent / "components.cem.json").read_text(encoding="utf-8"))["modules"][0]["declarations"][0]
    inherited = {member["name"] for member in declaration["members"] if "inheritedFrom" in member}
    assert {"agentConfig", "agentPrompt", "agentReset"} <= inherited
    assert {"setPluginConfigDefaults", "getPluginConfigDefaults", "setColumnConfigDefaults", "getColumnConfigDefaults"} <= inherited
    assert PerspectivePanel.schema is not None
    assert "perspective-agent-tool" in PerspectivePanel.schema.events
    assert "agent" not in {prop.name for prop in PerspectivePanel.schema.props}
    action = Invoke(by_id("workspace"), "agentConfig", obj({"url": "/chat", "docs": field("docs.body")})).to_dict()
    assert action["method"] == "agentConfig"
    assert Invoke(by_id("workspace"), "agentPrompt", field("prompt"), result="answer").to_dict()["result"] == "answer"


def test_the_workspace_panel_toggle_is_inherited_and_python_dispatchable():
    from spaday import Invoke, by_id

    declaration = json.loads((Path(__file__).parent.parent / "components.cem.json").read_text(encoding="utf-8"))["modules"][0]["declarations"][0]
    assert "toggleWorkspaceConfig" in {member["name"] for member in declaration["members"] if "inheritedFrom" in member}
    assert PerspectivePanel.schema is not None
    assert "perspective-toggle-workspace-settings" in PerspectivePanel.schema.events
    assert Invoke(by_id("workspace"), "toggleWorkspaceConfig", True).to_dict()["method"] == "toggleWorkspaceConfig"


def test_commands_example_authors_an_endpoint_action():
    from spaday_perspective.commands import commands_script, page

    serialized = json.dumps(page().to_node())
    assert "perspective-command" in serialized
    assert "/orders/delete" in serialized
    # the schema is a function, set by the page
    assert "setCommandSchema" in commands_script


def test_commands_example_validates_requests_and_updates_the_table():
    from starlette.testclient import TestClient

    from spaday_perspective.commands import app, records, table

    original = dict(records)
    try:
        with TestClient(app) as client:
            with client.websocket_connect("/perspective"):
                pass
            # the request carries the command's `hit.id`, the row's index values
            for data in ({}, [], {"id": True}, {"id": "1"}, {"id": 1}, {"id": [True]}, {"id": [1, 2]}):
                assert client.post("/orders/delete", json=data).status_code == 422
            assert client.post("/orders/delete", json={"id": [99]}).status_code == 404
            assert client.post("/orders/delete", json={"id": [3]}).status_code == 403
            assert table.size() == 3
            assert client.post("/orders/delete", json={"id": [1]}).json() == {"message": "Deleted order 1"}
            assert table.size() == 2
            assert 1 not in records
            assert client.post("/orders/delete", json={"id": [1]}).status_code == 404
    finally:
        records.clear()
        records.update(original)
        table.replace(list(original.values()))


def test_package_drives_bootstrap_asset_url():
    assert package.name == "perspective"
    assert [(schema.tag, schema.class_name) for schema in package.catalog] == [("perspective-panel", "PerspectivePanel")]
    assert 'src="/components/perspective/cdn/index.js"' in bootstrap(packages=[package])


def test_themes_match_the_panel():
    """THEMES is what a Python author discovers; the map in index.ts is what the panel applies."""
    source = (Path(__file__).parent.parent.parent / "js" / "src" / "ts" / "index.ts").read_text(encoding="utf-8")
    match = re.search(r"const THEMES: Record<string, string> = \{(.*?)\};", source, re.DOTALL)
    assert match is not None
    block = match.group(1)
    assert dict(re.findall(r'(\w+): "([^"]+)"', block)) == THEMES


def test_package_publishes_perspective_under_its_own_specifiers():
    html = bootstrap(packages=[package])
    assert '"@perspective-dev/viewer": "/components/perspective/vendor/@perspective-dev/viewer/dist/cdn/perspective-viewer.js"' in html
    # the bundle's own imports resolve through the map, so it must come first
    assert html.index('type="importmap"') < html.index('src="/components/perspective/cdn/index.js"')


def test_published_imports_are_served():
    for specifier, path in package.imports:
        assert (package.assets_dir / path).is_file(), f"{specifier} maps to {path}, which the build did not produce"
    # the CDN builds find their engine binaries beside them, laid out as in node_modules
    vendor = package.assets_dir / "vendor" / "@perspective-dev"
    assert (vendor / "viewer" / "dist" / "wasm" / "perspective-viewer.wasm").is_file()
    assert (vendor / "server" / "dist" / "wasm" / "perspective-server.wasm").is_file()


def test_generated_component_is_current():
    root = Path(__file__).parent.parent
    fresh = generate(str(root / "components.cem.json"))
    assert ast.dump(ast.parse(fresh)) == ast.dump(ast.parse((root / "components.py").read_text(encoding="utf-8")))


def test_perspective_python_pin_matches_the_bundled_js_client():
    # the frontend serves @perspective-dev/* at an exact version, and Perspective's
    # websocket wire protocol is version-locked but stable within a minor — the Python server
    # requirement must track the bundled client's minor
    root = Path(__file__).parent.parent.parent
    js_version = json.loads((root / "js" / "package.json").read_text(encoding="utf-8"))["dependencies"]["@perspective-dev/client"]
    major, minor = js_version.split(".")[:2]
    expected = f'"perspective-python>={major}.{minor},<{major}.{int(minor) + 1}"'
    assert expected in (root / "pyproject.toml").read_text(encoding="utf-8")
    # every bundled @perspective-dev package moves in lockstep with the client
    deps = json.loads((root / "js" / "package.json").read_text(encoding="utf-8"))["dependencies"]
    assert all(v == js_version for k, v in deps.items() if k.startswith("@perspective-dev/"))


def test_panel_serializes_viewer_options_and_declares_events():
    node = PerspectivePanel(settings=True, autosize=False, throttle=500, themes=["light", "dark"]).to_node()
    assert node["props"]["settings"] == {"Bool": True}
    assert node["props"]["autosize"] == {"Bool": False}
    assert node["props"]["throttle"] == {"Int": 500}
    assert node["props"]["themes"]["List"] == [{"Str": "light"}, {"Str": "dark"}]
    assert PerspectivePanel.schema is not None
    assert "perspective-config-update" in PerspectivePanel.schema.events


def test_panel_serializes_channel_controls_and_restore_options():
    node = PerspectivePanel(
        config={
            "channels": {"trades": {"title": "Trades", "columns": ["price"]}},
            "single_tab": True,
            "wait_for_table": True,
        },
    ).to_node()
    config = node["props"]["config"]["Map"]
    assert config["channels"]["Map"]["trades"]["Map"]["title"] == {"Str": "Trades"}
    assert config["single_tab"] == {"Bool": True}
    assert config["wait_for_table"] == {"Bool": True}


def test_icon_masks_match_the_panel():
    """The icons the docs name are the masks icons.ts defines; the rest are Perspective's."""
    source = (Path(__file__).parent.parent.parent / "js" / "src" / "ts" / "icons.ts").read_text(encoding="utf-8")
    assert set(re.findall(r"--psp-icon--(\w+)--mask-image", source)) == {"delete", "add", "share"}
