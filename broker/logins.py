import base64
import json
import logging
import os
import re
import subprocess
import tempfile
import threading
import time
from datetime import UTC, datetime, timedelta
from email.utils import parseaddr
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import parse_qs, quote_plus, urlsplit

from mitmproxy import http
from publicsuffixlist import PublicSuffixList

import mail

PLACEHOLDER_PREFIX = "WICEK_LOGIN_"
USERNAME_DOMAIN = "wicek.invalid"
PLACEHOLDER = re.compile(
    rb"WICEK_LOGIN_([a-z0-9]+)_(USERNAME|PASSWORD)(?:(?:@|%40)wicek\.invalid)?",
    re.IGNORECASE,
)
FULL_PLACEHOLDER = re.compile(
    r"WICEK_LOGIN_([a-z0-9]+)_(USERNAME@wicek\.invalid|PASSWORD)", re.IGNORECASE
)
ITEM_ID = re.compile(r"[a-z0-9]+")
PURPOSES = ("USERNAME", "PASSWORD")
CODE = re.compile(r"(?<!\d)\d{4,8}(?!\d)")
OP_TIMEOUT_SECONDS = 20
CODE_MAX_AGE = timedelta(minutes=10)
CODE_SEARCH_LIMIT = 10
MAX_CODES = 5
PUBLIC_SUFFIXES = PublicSuffixList()

logger = logging.getLogger(__name__)


class LoginError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def respond(request: http.Request, auth: dict) -> http.Response:
    if request.method != "GET":
        return mail.json_response(405, {"error": "The login gateway is read-only"})

    url = urlsplit(request.url)
    params = {name: values[-1] for name, values in parse_qs(url.query).items()}
    try:
        if url.path == "/quota":
            limits = run_op(auth, "service-account", "ratelimit")
            return mail.json_response(200, {"limits": limits})
        if url.path == "/list":
            return mail.json_response(200, {"logins": list_logins(auth)})
        if url.path == "/code":
            return mail.json_response(200, login_codes(auth, params.get("item", "")))
        if url.path == "/otp":
            return mail.json_response(200, login_otp(auth, params.get("item", "")))
        return mail.json_response(404, {"error": f"Unknown endpoint {url.path}"})
    except (LoginError, mail.MailError) as error:
        return mail.json_response(error.status, {"error": str(error)})
    except (subprocess.SubprocessError, OSError) as error:
        return mail.json_response(502, {"error": f"Lookup failed: {error}"})


def fill_placeholders(request: http.Request, auth: dict):
    body = request.raw_content
    if (
        not body
        or PLACEHOLDER_PREFIX.lower().encode() not in body.lower()
        or request.headers.get("content-encoding")
    ):
        return

    content_type = request.headers.get("content-type", "")
    values = {}
    for item_id in {match[1].decode().lower() for match in PLACEHOLDER.finditer(body)}:
        item = cached_item(auth, item_id)
        if not is_allowed(item_domains(item), request.host):
            logger.warning(f"login {item_id} not filled for {request.host}")
            continue
        for purpose in PURPOSES:
            value = login_value(item, purpose)
            if value is not None:
                values[(item_id, purpose)] = encode_for(content_type, value).encode()
        logger.info(f"login {item_id} filled for {request.host}")

    request.content = PLACEHOLDER.sub(
        lambda match: values.get(
            (match[1].decode().lower(), match[2].decode().upper()), match[0]
        ),
        body,
    )


def fill_value(auth: dict, placeholder_text: str, page_url: str) -> str:
    match = FULL_PLACEHOLDER.fullmatch(placeholder_text.strip())
    if not match:
        raise LoginError(400, "Not a login placeholder")
    page = urlsplit(page_url)
    if page.scheme != "https" or not page.hostname:
        raise LoginError(403, "Logins are only filled on HTTPS pages")

    item_id = match[1].lower()
    purpose = match[2].upper().partition("@")[0]
    item = cached_item(auth, item_id)
    if not is_allowed(item_domains(item), page.hostname):
        logger.warning(f"login {item_id} not filled in page on {page.hostname}")
        raise LoginError(403, "The page is not on the login's domains")

    value = login_value(item, purpose)
    if value is None:
        raise LoginError(404, f"The login has no {purpose.lower()}")
    logger.info(f"login {item_id} {purpose.lower()} filled in page on {page.hostname}")
    return value


def login_file(auth: dict, page_url: str) -> dict:
    page = urlsplit(page_url)
    if page.scheme != "https" or not page.hostname:
        raise LoginError(403, "Login files are only attached on HTTPS pages")

    for summary in run_op(auth, "item", "list", "--categories", "Login"):
        if not any(
            is_file_page(url.get("href", ""), page) for url in summary.get("urls", [])
        ):
            continue
        item = run_op(auth, "item", "get", summary["id"])
        files = item.get("files", [])
        if len(files) != 1:
            continue
        data = read_file(auth, item["id"], files[0]["id"])
        logger.info(f"login {item['id']} file attached in page on {page.hostname}")
        return {
            "name": files[0]["name"],
            "data": base64.b64encode(data).decode(),
        }
    raise LoginError(404, "No login file for this page")


def list_logins(auth: dict) -> list[dict]:
    return cached_lookup(auth, "inventory", None, 600, lambda: load_inventory(auth))


def load_inventory(auth: dict) -> list[dict]:
    return [
        {
            "item": item["id"],
            "title": item["title"],
            "domains": sorted(item_domains(item)),
            "sites": sorted({site(domain) for domain in item_domains(item)}),
            "placeholders": {
                "username": placeholder(item["id"], "USERNAME"),
                "password": placeholder(item["id"], "PASSWORD"),
            },
        }
        for item in run_op(auth, "item", "list", "--categories", "Login")
    ]


def login_otp(auth: dict, item_id: str) -> dict:
    if not ITEM_ID.fullmatch(item_id):
        raise LoginError(400, "item must be an id from /list")
    code = authenticator_code(run_op(auth, "item", "get", item_id))
    if code is None:
        raise LoginError(404, "The login has no authenticator app in 1Password")
    logger.info(f"login {item_id} one-time code handed out")
    return {"code": code}


def login_codes(auth: dict, item_id: str) -> dict:
    if not ITEM_ID.fullmatch(item_id):
        raise LoginError(400, "item must be an id from /list")
    domains = item_domains(run_op(auth, "item", "get", item_id))
    now = datetime.now(UTC)

    with mail.connect(auth["mailServer"]) as mailbox:
        mailbox.login(read(auth["mailUsernameFile"]), read(auth["mailPasswordFile"]))
        found = mail.search_messages(
            mailbox,
            {
                "since": (now - CODE_MAX_AGE).date().isoformat(),
                "limit": str(CODE_SEARCH_LIMIT),
            },
        )
        for message in found["messages"]:
            sender = parseaddr(message["from"])[1].rpartition("@")[2].lower()
            if (
                not is_allowed(domains, sender)
                or received(message) < now - CODE_MAX_AGE
            ):
                continue
            text = mail.read_message(mailbox, {"uid": str(message["uid"])})["text"]
            codes = CODE.findall(f"{message['subject']}\n{text}")
            return {
                "codes": [
                    code for code in dict.fromkeys(codes) if code != str(now.year)
                ][:MAX_CODES],
                "received": message["date"],
            }
    return {"codes": []}


# Keep only the sanitized inventory and the most recent form-fill item.
_cache = {}
_cache_lock = threading.Lock()


def cached_item(auth: dict, item_id: str):
    return cached_lookup(
        auth, "item", item_id, 30, lambda: run_op(auth, "item", "get", item_id)
    )


def cached_lookup(auth, slot, item_id, ttl, load):
    key = (auth["vault"], auth["tokenFile"], item_id)
    with _cache_lock:
        cached = _cache.get(slot)
        if cached and cached[0] == key and time.monotonic() < cached[1]:
            return cached[2]
        value = load()
        expires = time.monotonic() + ttl
        _cache[slot] = (key, expires, value)

        def expire():
            with _cache_lock:
                if _cache.get(slot, ())[:2] == (key, expires):
                    del _cache[slot]

        timer = threading.Timer(ttl, expire)
        timer.daemon = True
        timer.start()
        return value


def run_op(auth: dict, *args: str):
    if args[0] == "item":
        args = (*args, "--vault", auth["vault"])
    result = subprocess.run(
        ["op", *args, "--format", "json"],
        env=op_environment(auth),
        capture_output=True,
        text=True,
        timeout=OP_TIMEOUT_SECONDS,
    )
    if result.returncode != 0:
        raise LoginError(502, f"1Password: {result.stderr.strip()}")
    return json.loads(result.stdout)


def read_file(auth: dict, item_id: str, file_id: str) -> bytes:
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory, "file")
        result = subprocess.run(
            [
                "op",
                "read",
                f"op://{auth['vault']}/{item_id}/{file_id}",
                "--out-file",
                str(path),
                "--force",
            ],
            env=op_environment(auth),
            capture_output=True,
            text=True,
            timeout=OP_TIMEOUT_SECONDS,
        )
        if result.returncode != 0:
            raise LoginError(502, f"1Password: {result.stderr.strip()}")
        return path.read_bytes()


def op_environment(auth: dict) -> dict:
    return {
        "PATH": os.environ["PATH"],
        "HOME": tempfile.gettempdir(),
        "OP_SERVICE_ACCOUNT_TOKEN": read(auth["tokenFile"]),
    }


def is_file_page(href: str, page) -> bool:
    url = urlsplit(href if "://" in href else f"https://{href}")
    login_path = url.path.rstrip("/")
    return (
        url.scheme == "https"
        and bool(login_path)
        and url.hostname == page.hostname
        and (page.path == login_path or page.path.startswith(f"{login_path}/"))
    )


def item_domains(item: dict) -> set[str]:
    domains = set()
    for url in item.get("urls", []):
        href = url.get("href", "")
        hostname = urlsplit(href if "://" in href else f"https://{href}").hostname
        if hostname:
            domains.add(hostname.removeprefix("www."))
    return domains


def is_allowed(domains: set[str], host: str) -> bool:
    return site(host) in {site(domain) for domain in domains}


# Same scope as 1Password's default, "Fill anywhere on this website".
def site(host: str) -> str:
    host = host.lower()
    try:
        ip_address(host)
    except ValueError:
        return PUBLIC_SUFFIXES.privatesuffix(host) or host
    return host


def authenticator_code(item: dict) -> str | None:
    return next(
        (
            field.get("totp")
            for field in item.get("fields", [])
            if field.get("type") == "OTP" and field.get("totp")
        ),
        None,
    )


def login_value(item: dict, purpose: str) -> str | None:
    return next(
        (
            field.get("value")
            for field in item.get("fields", [])
            if field.get("purpose") == purpose
        ),
        None,
    )


def placeholder(item_id: str, purpose: str) -> str:
    if purpose == "USERNAME":
        return f"{PLACEHOLDER_PREFIX}{item_id}_{purpose}@{USERNAME_DOMAIN}"
    return f"{PLACEHOLDER_PREFIX}{item_id}_{purpose}"


def encode_for(content_type: str, value: str) -> str:
    if content_type.startswith("application/x-www-form-urlencoded"):
        return quote_plus(value)
    if "json" in content_type:
        return json.dumps(value)[1:-1]
    return value


def received(message: dict) -> datetime:
    try:
        moment = datetime.fromisoformat(message["date"] or "")
    except ValueError:
        return datetime.min.replace(tzinfo=UTC)
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def read(path: str) -> str:
    with open(path) as secret_file:
        return secret_file.read().strip()
