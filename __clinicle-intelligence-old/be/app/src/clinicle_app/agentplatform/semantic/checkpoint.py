"""semantic/checkpointer.ts: LangGraph's checkpoints, so a workflow that waits for a person survives a restart.

Python's checkpoints are in tables of their own, `graph_checkpoints_py` and `graph_writes_py`, laid out as Node's
`graph_checkpoints` and `graph_writes`: neither runtime reads the other's rows. Nothing creates them but
`create_tables`, which nothing in the app calls yet (Slice 5g decides when). Rows are namespaced by workspace.

Whatever can write the file can write these rows, so they are read as data only. The serialiser is JSON: reading a row
builds dicts, lists, strings, numbers, booleans, None and, for rows typed `interrupts`, LangGraph's `Interrupt` of such
values. It imports no module and calls nothing a row names. LangGraph's own serialiser is not used: it rebuilds the
classes its msgpack rows name (and can fall back to pickle).
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Iterator, Sequence
from typing import Any, Final, cast

from . import tracing as _tracing  # noqa: F401  # pyright: ignore[reportUnusedImport]  (tracing off first)

# isort: split
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import (
    WRITES_IDX_MAP,
    BaseCheckpointSaver,
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
    copy_checkpoint,
    get_checkpoint_id,
    writes_sort_key,
)
from langgraph.types import Interrupt

from ...core.jscompat import js_json_dumps, js_json_loads
from .store import PlatformStore, Row, now_ms

_TABLES: Final = (
    """CREATE TABLE IF NOT EXISTS graph_checkpoints_py (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  checkpoint_type TEXT NOT NULL,
  checkpoint BLOB NOT NULL,
  metadata_type TEXT NOT NULL,
  metadata BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, thread_id, checkpoint_ns, checkpoint_id)
)""",
    """CREATE TABLE IF NOT EXISTS graph_writes_py (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  channel TEXT NOT NULL,
  value_type TEXT NOT NULL,
  value BLOB NOT NULL,
  task_path TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
)""",
)


def _plain(value: object) -> object:
    """The value as JSON holds it, or a refusal: nothing else is ever stored."""
    if value is None or isinstance(value, bool | int | float | str):
        return value
    if isinstance(value, list | tuple):
        return [_plain(item) for item in cast("Sequence[object]", value)]
    if isinstance(value, dict):
        entries = cast("dict[object, object]", value)
        if not all(isinstance(key, str) for key in entries):
            raise TypeError("A workflow checkpoint's keys are strings.")
        return {key: _plain(item) for key, item in entries.items()}
    if isinstance(value, BaseException):  # a failed step's write: what it said, never the object
        return {"name": type(value).__name__, "message": str(value)}
    raise TypeError(f"A workflow checkpoint cannot hold a {type(value).__name__}.")


def _encode(value: object) -> bytes:
    text = js_json_dumps(value)
    if text is None:
        raise TypeError("A workflow checkpoint cannot hold this value.")
    return text.encode("utf-8")


class JsonSerde:
    """JSON only, both ways (the module's note says why)."""

    def dumps_typed(self, obj: Any) -> tuple[str, bytes]:
        if isinstance(obj, tuple | list) and obj and all(isinstance(one, Interrupt) for one in cast("list[Any]", obj)):
            pauses = cast("list[Interrupt[Any]]", obj)
            if any(one.response_schema is not None for one in pauses):
                raise TypeError("A workflow interrupt carries no response schema.")
            return "interrupts", _encode([[_plain(one.value), one.id] for one in pauses])
        return "json", _encode(_plain(cast("object", obj)))

    def loads_typed(self, data: tuple[str, bytes]) -> Any:
        kind, raw = data
        if kind not in ("json", "interrupts"):
            raise ValueError(f"A workflow checkpoint of type {kind!r} is not read.")
        value = cast("Any", js_json_loads(raw.decode("utf-8")))
        if kind == "json":
            return value
        pauses: list[Interrupt[Any]] = []
        for one, identity in value:
            if not isinstance(identity, str):
                raise ValueError("A workflow interrupt's id is a string.")
            pauses.append(Interrupt(value=one, id=identity))
        return pauses


def _configurable(config: RunnableConfig) -> dict[str, Any]:
    return config.get("configurable") or {}


def _thread_of(config: RunnableConfig) -> str | None:
    value = _configurable(config).get("thread_id")
    return value if isinstance(value, str) and value else None


def _namespace_of(config: RunnableConfig) -> str:
    value = _configurable(config).get("checkpoint_ns")
    return value if isinstance(value, str) else ""


def _checkpoint_of(config: RunnableConfig) -> str | None:
    return get_checkpoint_id(config) if config.get("configurable") else None


class PlatformCheckpointSaver(BaseCheckpointSaver[int]):
    """`PlatformCheckpointSaver`, on the platform's store. Its async methods do the same work: SQLite is not awaited,
    as in the TypeScript."""

    serde: Any

    def __init__(self, platform: PlatformStore, now: Callable[[], int] = now_ms) -> None:
        super().__init__(serde=JsonSerde())
        self._platform, self._now = platform, now

    def with_allowlist(self, extra_allowlist: object) -> PlatformCheckpointSaver:
        """The serialiser rebuilds no class, so there is nothing to allow."""
        return self

    def create_tables(self) -> None:
        with self._platform.transaction():
            for statement in _TABLES:
                self._platform.run(statement)

    def _tuple_of(self, row: Row) -> CheckpointTuple:
        writes = self._platform.all(
            "SELECT task_id, idx, channel, value_type, value, task_path FROM graph_writes_py "
            "WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
            self._platform.workspace_id, row["thread_id"], row["checkpoint_ns"], row["checkpoint_id"],
        )  # fmt: skip
        writes.sort(key=lambda write: writes_sort_key(write["task_path"], write["task_id"], write["idx"]))
        pending = [
            (write["task_id"], write["channel"], self.serde.loads_typed((write["value_type"], write["value"])))
            for write in writes
        ]
        where = {"thread_id": row["thread_id"], "checkpoint_ns": row["checkpoint_ns"]}
        parent = row["parent_checkpoint_id"]
        return CheckpointTuple(
            config={"configurable": {**where, "checkpoint_id": row["checkpoint_id"]}},
            checkpoint=self.serde.loads_typed((row["checkpoint_type"], row["checkpoint"])),
            metadata=self.serde.loads_typed((row["metadata_type"], row["metadata"])),
            parent_config={"configurable": {**where, "checkpoint_id": parent}} if parent else None,
            pending_writes=pending,
        )

    def get_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        thread = _thread_of(config)
        if not thread:
            return None
        wanted = _checkpoint_of(config)
        keys = (self._platform.workspace_id, thread, _namespace_of(config))
        if wanted:
            row = self._platform.get(
                "SELECT * FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? "
                "AND checkpoint_id = ?", *keys, wanted,
            )  # fmt: skip
        else:
            row = self._platform.get(
                "SELECT * FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? "
                "ORDER BY checkpoint_id DESC LIMIT 1", *keys,
            )  # fmt: skip
        return self._tuple_of(row) if row else None

    def list(
        self,
        config: RunnableConfig | None,
        *,
        filter: dict[str, Any] | None = None,
        before: RunnableConfig | None = None,
        limit: int | None = None,
    ) -> Iterator[CheckpointTuple]:
        thread = _thread_of(config) if config else None
        if not config or not thread:
            return
        where = ["workspace_id = ?", "thread_id = ?"]
        params: list[object] = [self._platform.workspace_id, thread]
        if "checkpoint_ns" in _configurable(config):
            where.append("checkpoint_ns = ?")
            params.append(_namespace_of(config))
        only = _checkpoint_of(config)
        if only:
            where.append("checkpoint_id = ?")
            params.append(only)
        earlier = _checkpoint_of(before) if before else None
        if earlier:
            where.append("checkpoint_id < ?")
            params.append(earlier)
        sql = f"SELECT * FROM graph_checkpoints_py WHERE {' AND '.join(where)} ORDER BY checkpoint_id DESC"  # noqa: S608
        left = limit
        for row in self._platform.all(sql, *params):
            if left is not None and left <= 0:
                return
            found = self._tuple_of(row)
            metadata = cast("dict[str, Any]", found.metadata or {})
            if filter and not all(key in metadata and metadata[key] == value for key, value in filter.items()):
                continue
            if left is not None:
                left -= 1
            yield found

    def put(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        thread = _thread_of(config)
        if not thread:
            raise ValueError("A workflow checkpoint needs a thread id.")
        namespace = _namespace_of(config)
        kind, serialized = self.serde.dumps_typed(copy_checkpoint(checkpoint))
        metadata_kind, serialized_metadata = self.serde.dumps_typed(metadata)
        self._platform.run(
            "INSERT INTO graph_checkpoints_py (workspace_id, thread_id, checkpoint_ns, checkpoint_id, "
            "parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, thread_id, checkpoint_ns, checkpoint_id) "
            "DO UPDATE SET checkpoint_type = excluded.checkpoint_type, checkpoint = excluded.checkpoint, "
            "metadata_type = excluded.metadata_type, metadata = excluded.metadata",
            self._platform.workspace_id, thread, namespace, checkpoint["id"], _checkpoint_of(config) or None,
            kind, serialized, metadata_kind, serialized_metadata, self._now(),
        )  # fmt: skip
        return {"configurable": {"thread_id": thread, "checkpoint_ns": namespace, "checkpoint_id": checkpoint["id"]}}

    def put_writes(
        self, config: RunnableConfig, writes: Sequence[tuple[str, Any]], task_id: str, task_path: str = ""
    ) -> None:
        thread = _thread_of(config)
        wanted = _checkpoint_of(config)
        if not thread or not wanted:
            raise ValueError("Workflow writes need a thread id and a checkpoint id.")
        namespace = _namespace_of(config)
        serialized = [
            (channel, WRITES_IDX_MAP.get(channel, index), self.serde.dumps_typed(value))
            for index, (channel, value) in enumerate(writes)
        ]
        with self._platform.transaction():
            for channel, index, (kind, value) in serialized:
                # An ordinary write is kept as first written; a special one (an interrupt, a resume, an error) replaces
                # its slot.
                self._platform.run(
                    f"INSERT OR {'IGNORE' if index >= 0 else 'REPLACE'} INTO graph_writes_py (workspace_id, thread_id, "  # noqa: S608
                    "checkpoint_ns, checkpoint_id, task_id, idx, channel, value_type, value, task_path) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    self._platform.workspace_id, thread, namespace, wanted, task_id, index, channel, kind, value,
                    task_path,
                )  # fmt: skip

    def delete_thread(self, thread_id: str) -> None:
        keys = (self._platform.workspace_id, thread_id)
        with self._platform.transaction():
            self._platform.run("DELETE FROM graph_writes_py WHERE workspace_id = ? AND thread_id = ?", *keys)
            self._platform.run("DELETE FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ?", *keys)

    def compact(self, thread_id: str) -> None:
        """Keeps a waiting thread's latest checkpoint and drops the steps before it, which nothing resumes from."""
        keys = (self._platform.workspace_id, thread_id)
        latest = self._platform.get(
            "SELECT checkpoint_id FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? "
            "AND checkpoint_ns = '' ORDER BY checkpoint_id DESC LIMIT 1", *keys,
        )  # fmt: skip
        if latest is None:
            return
        with self._platform.transaction():
            self._platform.run(
                "DELETE FROM graph_writes_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id < ?",
                *keys, latest["checkpoint_id"],
            )  # fmt: skip
            self._platform.run(
                "DELETE FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id < ?",
                *keys, latest["checkpoint_id"],
            )  # fmt: skip

    async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        return self.get_tuple(config)

    async def alist(
        self,
        config: RunnableConfig | None,
        *,
        filter: dict[str, Any] | None = None,
        before: RunnableConfig | None = None,
        limit: int | None = None,
    ) -> AsyncIterator[CheckpointTuple]:
        for found in self.list(config, filter=filter, before=before, limit=limit):
            yield found

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        return self.put(config, checkpoint, metadata, new_versions)

    async def aput_writes(
        self, config: RunnableConfig, writes: Sequence[tuple[str, Any]], task_id: str, task_path: str = ""
    ) -> None:
        self.put_writes(config, writes, task_id, task_path)

    async def adelete_thread(self, thread_id: str) -> None:
        self.delete_thread(thread_id)
