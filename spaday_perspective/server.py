"""Host native Perspective tables on a Starlette websocket route."""

from __future__ import annotations

from functools import cached_property
from inspect import isawaitable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    import perspective
    from starlette.routing import WebSocketRoute
    from starlette.websockets import WebSocket


class PerspectiveServer:
    """A shared Perspective server or a route that resolves a server per connection.

    A resolver receives the websocket before acceptance. Return a native server
    for the authenticated user or None to refuse the connection.
    """

    def __init__(
        self,
        path: str = "/perspective",
        *,
        server: perspective.Server | None = None,
        resolve: Callable[[WebSocket], perspective.Server | None | Awaitable[perspective.Server | None]] | None = None,
    ):
        if not path.startswith("/") or path.startswith("//") or any(c in path for c in "?#{}"):
            raise ValueError("Expected a local websocket path such as /perspective")
        if server is not None and resolve is not None:
            raise ValueError("Pass either server or resolve")
        if server is None and resolve is None:
            import perspective

            server = perspective.Server()
        self.path = path
        self._server = server
        self._resolve = resolve

    @property
    def server(self) -> perspective.Server:
        """The native server for a shared route."""
        if self._server is None:
            raise RuntimeError("This route resolves its server per connection")
        return self._server

    @cached_property
    def client(self) -> perspective.Client:
        """The local client for creating and opening shared tables."""
        return self.server.new_local_client()

    def table(self, data: Any, *, name: str, **options: Any) -> perspective.Table:
        """Create a named table using Perspective's native table options."""
        return self.client.table(data, name=name, **options)

    def __getitem__(self, name: str) -> dict[str, str]:
        """Reference a table in viewer config without opening it."""
        return {"name": name, "ws_url": self.path}

    def route(self) -> WebSocketRoute:
        """Build a Starlette route for use in spaday's serve(routes=...)."""
        from perspective.handlers.starlette import PerspectiveStarletteHandler
        from starlette.routing import WebSocketRoute
        from starlette.websockets import WebSocketDisconnect

        async def endpoint(websocket: WebSocket) -> None:
            if self._resolve is None:
                server = self.server
            else:
                result = self._resolve(websocket)
                server = await result if isawaitable(result) else result
                if server is None:
                    # Before the upgrade Starlette sends HTTP 403, which browsers
                    # report as a network failure. Send the policy close without
                    # opening a Perspective session.
                    await websocket.accept()
                    await websocket.close(code=1008)
                    return
            try:
                await PerspectiveStarletteHandler(perspective_server=server, websocket=websocket).run()
            except WebSocketDisconnect:
                pass

        return WebSocketRoute(self.path, endpoint)
