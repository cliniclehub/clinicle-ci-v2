"""What a tool call looks like in a trace: ports of traceToolLook (be/ai/shared/usage-trace.ts), toolSurfaceKind and
TOOL_NAMESPACE (shared/tool-surface.ts), and the connected-apps servers (shared/own-apps.ts).

The patterns are JavaScript's: `.` stops at the four JavaScript line terminators, `$` is the end of the text.
"""

from __future__ import annotations

import re
from typing import Final

from ..core.jscompat import UNDEFINED, js_lower, js_to_string
from ..core.jsvalues import JsTypeError, object_lookup

_DOT: Final = "[^\n\r\u2028\u2029]"
TOOL_NAMESPACE: Final = re.compile(f"^(?:mcp__{_DOT}+?|[a-z][a-z0-9_-]{{0,31}})__")
_SERVER: Final = re.compile(f"^mcp__({_DOT}+?)__")
_COMPOSIO_ACTION: Final = re.compile(r"^([A-Z][A-Z0-9]+)_[A-Z0-9_]+\Z")
OWN_APPS_SERVER: Final = "own_apps"

SCREEN_TOUCHING_TOOLS: Final = frozenset({
    "screenshot", "click", "type_text", "press_key", "key_press", "scroll", "computer_batch", "open_url",
    "browser_click", "browser_fill", "browser_navigate", "browser_type", "browser_press", "browser_scroll",
    "browser_hover", "browser_drag", "browser_select_option", "browser_back", "browser_forward", "browser_screenshot",
    "agent_browser_open", "agent_browser_click", "agent_browser_fill", "agent_browser_type", "agent_browser_press",
    "agent_browser_select", "agent_browser_check", "agent_browser_screenshot", "agent_browser_hover",
    "agent_browser_upload", "agent_browser_navigate", "agent_browser_drag", "agent_browser_scroll",
    "agent_browser_tabs", "agent_browser_dialog", "agent_browser_eval", "double_click", "right_click", "drag",
    "hotkey", "move_cursor", "launch_app", "bring_to_front", "zoom",
})  # fmt: skip

_SERVER_ICONS: Final = {"phone": "phone", "data": "data", "dweb": "web", "browser": "browser", "computer": "computer"}
_OWN_SERVERS: Final = frozenset({"agents", "ogb", "composio", OWN_APPS_SERVER, *_SERVER_ICONS})
_BUILT_IN_ICONS: Final = [
    (re.compile(r"^(?:websearch|web_search|search_web|google_search|x_search|research)\Z"), "search"),
    (re.compile(r"^(?:webfetch|web_fetch|fetch|open_url|read_url|fetch_url)\Z"), "web"),
    (re.compile(
        r"^(?:bash|shell|terminal|run_command|execute|exec|vm_exec|computer_exec|run_shell_command|local_shell"
        r"|killshell|bashoutput)\Z"
    ), "terminal"),
    (re.compile(
        r"^(?:read|read_file|write|write_file|create_file|edit|multiedit|str_replace|apply_patch|notebookedit|delete"
        r"|grep|glob|find|ls|list_files|attach_file|view|tool_result_read)\Z"
    ), "files"),
    (re.compile(r"^(?:memory|remember|recall|memory_[a-z_]+|search_memory|save_memory|session_search|session_read)\Z"),
     "memory"),
    (re.compile(r"^(?:routine|routines|schedule|cron)(?:_[a-z_]+)?\Z|^[a-z_]*(?:routine|trigger)[a-z_]*\Z"), "routine"),
    (re.compile(r"^(?:publish_app|publish_page|unpublish_page|[a-z_]*page_publish[a-z_]*|pages?_[a-z_]+)\Z"), "page"),
    (re.compile(r"^(?:show_html|show_widget|render_widget|show_chart|show_table|show_card|widget|[a-z_]*_card)\Z"),
     "widget"),
    (re.compile(
        r"^(?:coordinate_bots|ask_bots?|delegate|task|agent|assignment_status|send_to_bot|select_computer|create_bot)\Z"
    ), "bots"),
    (re.compile(
        r"^(?:(?:open|start|list|close|retry)_threads?|list_bots|list_rooms|list_room_targets|post_to_room|create_room"
        r"|manage_room)\Z"
    ), "bots"),
    (re.compile(r"^(?:phone|android|adb)(?:_[a-z_]+)?\Z"), "phone"),
    (re.compile(r"^(?:todowrite|update_plan|plan|think)\Z"), "plan"),
    (re.compile(r"^(?:generate_image|image_generation|imagegen|create_image)\Z"), "image"),
]  # fmt: skip


def is_connected_apps_server(server: str) -> bool:
    return server in ("composio", OWN_APPS_SERVER)


def strip_namespace(name: str) -> str:
    """`name.replace(TOOL_NAMESPACE, "")`."""
    return TOOL_NAMESPACE.sub("", name, count=1)


def tool_surface_kind(tool_name: str) -> str | None:
    """Whether a tool belongs to a screen place: the built-in browser, a computer, or neither."""
    name = js_lower(tool_name)
    if name.startswith(("mcp__browser__", "browser__")):
        return "browser"
    if name.startswith(("mcp__computer__", "computer__", "computer_")):
        return "computer"
    bare = strip_namespace(name)
    if bare in ("browser_click", "browser_fill"):
        return "computer"
    if bare.startswith(("agent_browser_", "browser_")):
        return "browser"
    return "computer" if bare in SCREEN_TOUCHING_TOOLS else None


def _replace_refusal(name: object) -> JsTypeError:
    """What `name.replace(...)` throws when the name is not a string."""
    if name is UNDEFINED or name is None:
        what = "undefined" if name is UNDEFINED else "null"
        return JsTypeError(f"Cannot read properties of {what} (reading 'replace')")
    return JsTypeError("name.replace is not a function")


def trace_tool_look(name: object) -> dict[str, object]:
    """An icon, and the app or MCP server a tool call belongs to."""
    server_match = _SERVER.search(js_to_string(name))
    server = server_match[1] if server_match else None
    if not isinstance(name, str):
        raise _replace_refusal(name)
    bare = strip_namespace(name)
    composio = _COMPOSIO_ACTION.search(bare)
    if composio and composio[1] != "COMPOSIO":
        return {"icon": "app", "app": js_lower(composio[1])}
    if (server and is_connected_apps_server(server)) or composio:
        return {"icon": "app"}
    surface = tool_surface_kind(name)
    if surface:
        return {"icon": surface}
    lower = js_lower(bare)
    for pattern, icon in _BUILT_IN_ICONS:
        if pattern.search(lower):
            return {"icon": icon}
    if server:
        icon = object_lookup(_SERVER_ICONS, server)
        if icon is not UNDEFINED:
            return {"icon": icon}
        if server not in _OWN_SERVERS:
            return {"icon": "mcp", "server": server}
    return {"icon": "tool"}
