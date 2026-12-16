"""Validated authoring surface over the generated component binding."""

from collections.abc import Sequence
from typing import Any

from spaday.component import Child

from .components import PerspectivePanel as GeneratedPanel
from .config import validate_config


class PerspectivePanel(GeneratedPanel):
    """Perspective workspace with validation of literal configuration at serialization."""

    def __init__(
        self,
        *children: Child,
        key: str | None = None,
        config: Any = None,
        tables: Sequence[str | dict] | None = None,
        workspace: dict | str | None = None,
        theme: str | None = None,
        themes: Any = None,
        autosize: bool | None = None,
        autopause: bool | None = None,
        throttle: float | None = None,
        settings: bool | None = None,
        copyMethod: str | None = None,
        **props: Any,
    ) -> None:
        if tables is not None or workspace is not None:
            config = {} if config is None else {**config}
            if tables is not None:
                if "tables" in config:
                    raise TypeError("Pass tables either directly or in config")
                if isinstance(tables, str) or not isinstance(tables, Sequence):
                    raise TypeError("Pass tables as a sequence of table names or mappings")
                config["tables"] = list(tables)
            if workspace is not None:
                if "workspace" in config or "layout" in config:
                    raise TypeError("Pass workspace either directly or in config")
                config["workspace"] = workspace
        super().__init__(
            *children,
            key=key,
            config=config,
            theme=theme,
            themes=themes,
            autosize=autosize,
            autopause=autopause,
            throttle=throttle,
            settings=settings,
            copyMethod=copyMethod,
            **props,
        )

    def to_node(self) -> dict:
        if self._props.get("config") is not None:
            validate_config(self._props["config"])
        if self._props.get("themes") is not None and not isinstance(self._props["themes"], list):
            raise ValueError("themes: expected array")
        return super().to_node()
