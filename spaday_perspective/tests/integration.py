"""One panel on a server with nothing else going on, served for the browser tests.

The example streams trades into its table all the time; the tests that create and watch tables of
their own use this server instead.
"""

import perspective
import uvicorn
from perspective.handlers.starlette import PerspectiveStarletteHandler
from spaday import element
from spaday.backends.starlette import serve
from starlette.routing import WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from spaday_perspective import PerspectivePanel, package

perspective_server = perspective.Server()
perspective_client = perspective_server.new_local_client()
perspective_client.table(
    [
        {"symbol": "AAPL", "quantity": 120, "price": 191.2},
        {"symbol": "MSFT", "quantity": 80, "price": 402.5},
        {"symbol": "NVDA", "quantity": 240, "price": 122.9},
    ],
    name="positions",
    index="symbol",
)

page = element("main").child(
    PerspectivePanel(
        id="panel",
        config={
            "clients": {"server": "/perspective"},
            "workspace": {
                "layout": {"type": "tab-layout", "tabs": ["positions"]},
                "panels": {"positions": {"table": "positions", "plugin": "Datagrid"}},
            },
        },
    ).style(display="block", width="640px", height="240px"),
)


async def perspective_socket(websocket: WebSocket) -> None:
    try:
        await PerspectiveStarletteHandler(perspective_server=perspective_server, websocket=websocket).run()
    except WebSocketDisconnect:
        pass


app = serve(
    page,
    packages=[package],
    routes=[WebSocketRoute("/perspective", perspective_socket)],
    title="spaday-perspective browser tests",
)

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8016)
