import perspective
import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from spaday_perspective import PerspectiveServer, PerspectiveViewer


def test_server_hosts_native_tables_and_references_serialize_by_name():
    shared = PerspectiveServer("/shared")
    private = PerspectiveServer("/mine", server=perspective.Server(name="Orders"))
    trades = shared.table([{"id": 1}], name="trades", index="id")
    assert isinstance(trades, perspective.Table)
    trades.update([{"id": 2}])
    assert shared.client.open_table("trades").size() == 2
    assert shared.server.new_local_client().get_hosted_table_names() == ["trades"]
    assert private.client.get_server_name() == "Orders"

    tables = [shared["trades"], private["orders"] | {"architecture": "client-server"}]
    workspace = {"layout": {"type": "tab-layout", "tabs": ["a", "b"]}, "panels": {"a": {"table": "trades"}, "b": {"table": "orders"}}}
    config = {"wait_for_table": True}
    viewer = PerspectiveViewer(tables=tables, workspace=workspace, config=config, theme="dark")
    raw = PerspectiveViewer(config={**config, "tables": tables, "workspace": workspace}, theme="dark")
    assert viewer.to_node() == raw.to_node()
    assert config == {"wait_for_table": True}
    assert tables == [{"name": "trades", "ws_url": "/shared"}, {"name": "orders", "ws_url": "/mine", "architecture": "client-server"}]


def test_viewer_validates_shorthand_and_rejects_ambiguous_config():
    shared = PerspectiveServer("/shared")
    with pytest.raises(ValueError, match="duplicate table name"):
        PerspectiveViewer(tables=["orders", shared["orders"]]).to_node()
    with pytest.raises(TypeError, match="sequence"):
        PerspectiveViewer(tables="orders")
    with pytest.raises(TypeError, match="tables"):
        PerspectiveViewer(tables=[], config={"tables": []})
    for key in ("layout", "workspace"):
        with pytest.raises(TypeError, match="workspace"):
            PerspectiveViewer(workspace={}, config={key: {}})


@pytest.mark.parametrize("path", ["", "relative", "//example.com", "ws://host/path", "/orders?user=bob", "/orders#tab"])
def test_route_requires_a_local_path(path):
    with pytest.raises(ValueError, match="path"):
        PerspectiveServer(path)


def test_resolved_route_has_no_default_server():
    with pytest.raises(ValueError, match="server"):
        PerspectiveServer("/mine", server=perspective.Server(), resolve=lambda ws: None)
    endpoint = PerspectiveServer("/mine", resolve=lambda ws: None)
    assert endpoint["orders"] == {"name": "orders", "ws_url": "/mine"}
    with pytest.raises(RuntimeError, match="per connection"):
        endpoint.table([{"id": 1}], name="orders")
    with TestClient(Starlette(routes=[endpoint.route()])) as client:
        with pytest.raises(WebSocketDisconnect) as refused, client.websocket_connect("/mine"):
            pytest.fail("Missing authorization should refuse the connection")
        assert refused.value.code == 1008


def test_resolve_runs_for_every_connection_before_accept():
    calls = []
    server = perspective.Server()

    def resolve(socket):
        calls.append(socket.client_state.name)
        return server

    endpoint = PerspectiveServer("/mine", resolve=resolve)
    with TestClient(Starlette(routes=[endpoint.route()])) as client:
        for _ in range(2):
            with client.websocket_connect("/mine"):
                pass
    assert calls == ["CONNECTING", "CONNECTING"]
