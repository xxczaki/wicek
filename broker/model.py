import json
import re

from mitmproxy import http

MESSAGES_PATH = "/v1/messages"
INLINE_SOURCE_TYPES = ("base64", "content", "text")
# Anthropic's own tools have dated types such as web_fetch_20250910. Tools the
# client runs have no type or "custom".
ANTHROPIC_TOOL_TYPE = re.compile(r"mcp_toolset|\w+_\d{8}")


def refusal(request: http.Request) -> str | None:
    """Why a model call could make Anthropic's servers contact another host."""
    if request.method != "POST" or request.path.split("?")[0] != MESSAGES_PATH:
        return "Only model calls are allowed"
    if "content-encoding" in request.headers:
        return "Encoded bodies are not allowed"
    try:
        body = json.loads(
            (request.raw_content or b"").decode(), object_pairs_hook=unique_keys
        )
    except (ValueError, RecursionError):
        return "The body is not unambiguous JSON"

    if not isinstance(body, dict):
        return "The body is not an object"
    # Its edits have dated types too, but they only trim the conversation
    body.pop("context_management", None)

    # Tools can also be declared inside messages, so look at every object
    pending = [body]
    while pending:
        value = pending.pop()
        if isinstance(value, list):
            pending.extend(value)
        elif isinstance(value, dict):
            pending.extend(value.values())
            if "mcp_servers" in value:
                return "MCP servers are not allowed"
            kind = value.get("type")
            if isinstance(kind, str) and ANTHROPIC_TOOL_TYPE.fullmatch(kind):
                return f"The {kind} tool is not allowed"
            source = value.get("source")
            if (
                isinstance(source, dict)
                and source.get("type") not in INLINE_SOURCE_TYPES
            ):
                return "Only inline images and documents are allowed"
    return None


def unique_keys(pairs: list[tuple[str, object]]) -> dict:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("Repeated key")
    return value
