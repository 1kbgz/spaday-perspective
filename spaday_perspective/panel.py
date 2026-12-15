"""Validated authoring surface over the generated component binding."""

from .components import PerspectivePanel as GeneratedPanel
from .config import validate_config

# props of earlier releases, which a component would otherwise accept and the browser ignore
_REMOVED = {
    "theme": "light and dark follow the page's CSS color-scheme; name a theme in config.workspace.theme",
    "settings": "name the panel whose sidebar is open in config.workspace.active, or invoke toggleConfig",
}


class PerspectivePanel(GeneratedPanel):
    """Perspective workspace with validation of literal configuration at serialization."""

    def to_node(self) -> dict:
        for name, instead in _REMOVED.items():
            if name in self._props or name in self._bindings:
                raise ValueError(f"{name} was removed; {instead}")
        if self._props.get("config") is not None:
            validate_config(self._props["config"])
        if self._props.get("themes") is not None and not isinstance(self._props["themes"], list):
            raise ValueError("themes: expected array")
        return super().to_node()
