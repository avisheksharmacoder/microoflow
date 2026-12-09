from importlib.metadata import PackageNotFoundError, version

from .app import App
from .graph import GraphError
from .registry import NodeContractError
from .runner import NodeRunRecord, RunContext
from .views import (
    CsvView,
    DataView,
    DictView,
    HTMLView,
    JsonView,
    ListView,
    MarkdownView,
    TableView,
)
from .workflows import WorkflowStorageError, WorkflowStore

try:
    __version__ = version("microoflow")
except PackageNotFoundError:  # pragma: no cover - source checkout fallback
    __version__ = "0.3.0"

__all__ = [
    "App",
    "CsvView",
    "DataView",
    "DictView",
    "GraphError",
    "HTMLView",
    "JsonView",
    "ListView",
    "MarkdownView",
    "NodeContractError",
    "NodeRunRecord",
    "RunContext",
    "TableView",
    "WorkflowStorageError",
    "WorkflowStore",
    "__version__",
]
