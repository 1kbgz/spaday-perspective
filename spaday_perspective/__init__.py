import json
from pathlib import Path

from spaday import ComponentPackage

from .config import Alignment, EditMode, Theme, validate_config
from .panel import PerspectivePanel
from .workspace import migrate_layout

__version__ = "0.12.0"

PerspectiveViewer = PerspectivePanel

# the exact version of each JS library the package serves, written by its JS build
_VERSIONS = Path(__file__).parent / "extension" / "versions.json"

package = ComponentPackage(
    name="perspective",
    assets_dir=Path(__file__).parent / "extension",
    assets=(("js", "cdn/index.js"),),
    components=(PerspectivePanel,),
    provides=json.loads(_VERSIONS.read_text(encoding="utf-8")) if _VERSIONS.exists() else {},
)

__all__ = [
    "Alignment",
    "EditMode",
    "PerspectivePanel",
    "PerspectiveViewer",
    "Theme",
    "migrate_layout",
    "package",
    "validate_config",
]
