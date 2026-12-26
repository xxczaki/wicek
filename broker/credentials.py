import asyncio
import base64
import fnmatch
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from mitmproxy import ctx, http, tls
from mitmproxy.net.http import url
from OpenSSL import SSL

import logins
import mail
import model

CONFIG_PATH = os.environ.get("BROKER_CONFIG", "/etc/broker/config.json")
LOGIN_TIMEOUT_SECONDS = 15
ENABLE_BANKING_TOKEN_LIFETIME_SECONDS = 3600
GOOGLE_TOKEN_LIFETIME_SECONDS = 3600
GOOGLE_TOKEN_REFRESH_MARGIN_SECONDS = 300
GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token"
GITHUB_API_URL = "https://api.github.com"
GITHUB_APP_JWT_LIFETIME_SECONDS = 540
GITHUB_APP_CLOCK_SKEW_SECONDS = 60
GITHUB_TOKEN_REFRESH_MARGIN_SECONDS = 300

STRIPPED_REQUEST_HEADERS = (
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-api-key",
    "x-csrf-token",
)
STRIPPED_RESPONSE_HEADERS = ("set-cookie", "x-csrf-token", "x-updated-csrf-token")

# These read the request body. Requests with any other auth type are streamed.
BUFFERED_AUTH_TYPES = ("claude", "imap", "logins", "unifi")


@dataclass
class UnifiSession:
    cookie: str
    csrf_token: str


@dataclass
class GoogleToken:
    value: str
    expires_at: float


@dataclass
class GitHubAppToken:
    value: str
    expires_at: float


@dataclass
class Rule:
    host: str
    auth: dict
    methods: list[str] | None = None
    paths: list[str] | None = None
    insecure_tls: bool = False
    unifi_session: UnifiSession | None = field(default=None, repr=False)
    google_token: GoogleToken | None = field(default=None, repr=False)

    def matches(self, hostname: str) -> bool:
        return fnmatch.fnmatchcase(hostname.lower(), self.host.lower())

    def allows_path(self, path: str) -> bool:
        if not self.paths:
            return True
        # The upstream may resolve ".." after this check, even if encoded twice
        decoded = urllib.parse.unquote(urllib.parse.unquote(path))
        if {".", ".."} & set(re.split(r"[/\\]", decoded)):
            return False
        return any(fnmatch.fnmatchcase(path, pattern) for pattern in self.paths)


class CredentialBroker:
    def __init__(self, rules: list[Rule], block_unlisted: bool = False):
        self.rules = rules
        self.block_unlisted = block_unlisted
        self.login_lock = asyncio.Lock()
        self.github_app_tokens: dict[tuple[str, ...], GitHubAppToken] = {}

    @classmethod
    def from_file(cls, path: str) -> "CredentialBroker":
        with open(path) as config_file:
            config = json.load(config_file)
        return cls(
            [
                Rule(
                    host=entry["host"],
                    auth=entry["auth"],
                    methods=entry.get("methods"),
                    paths=entry.get("paths"),
                    insecure_tls=entry.get("insecureTls", False),
                )
                for entry in config["hosts"]
            ],
            block_unlisted=config.get("blockUnlisted", False),
        )

    def running(self):
        ctx.options.update(allow_hosts=[host_pattern(rule.host) for rule in self.rules])

    def rule_for(self, hostname: str | None) -> Rule | None:
        if not hostname:
            return None
        return next((rule for rule in self.rules if rule.matches(hostname)), None)

    def tls_start_server(self, data: tls.TlsData):
        server = data.context.server
        rule = self.rule_for(server.address[0] if server.address else None)
        if not rule:
            return

        # mitmproxy would copy the server name the client asked for
        server.sni = server.address[0]
        if rule.insecure_tls and data.ssl_conn is None:
            ctx.master.addons.get("tlsconfig").tls_start_server(data)
            data.ssl_conn.set_verify(SSL.VERIFY_NONE, None)

    def http_connect(self, flow: http.HTTPFlow):
        if self.block_unlisted and not self.rule_for(flow.request.host):
            flow.response = not_allowed(flow.request.host)

    async def requestheaders(self, flow: http.HTTPFlow):
        rule = self.rule_for(flow.request.host)
        if rule and rule.auth["type"] not in BUFFERED_AUTH_TYPES:
            await self.prepare_request(rule, flow)
            flow.request.stream = not flow.response

    async def request(self, flow: http.HTTPFlow):
        rule = self.rule_for(flow.request.host)
        if rule and rule.auth["type"] in BUFFERED_AUTH_TYPES:
            await self.prepare_request(rule, flow)
        elif not rule and self.block_unlisted and not flow.response:
            flow.response = not_allowed(flow.request.host)

    async def prepare_request(self, rule: Rule, flow: http.HTTPFlow):
        flow.request.host_header = url.hostport(
            flow.request.scheme, flow.request.host, flow.request.port
        )

        if rule.methods and flow.request.method not in rule.methods:
            flow.response = http.Response.make(
                405,
                json.dumps(
                    {"error": f"{flow.request.method} is not allowed on {rule.host}"}
                ),
                {"content-type": "application/json"},
            )
            return

        if not rule.allows_path(flow.request.path.split("?")[0]):
            flow.response = http.Response.make(
                403,
                json.dumps({"error": f"This path is not allowed on {rule.host}"}),
                {"content-type": "application/json"},
            )
            return

        if rule.auth["type"] == "imap":
            flow.response = await asyncio.to_thread(
                mail.respond,
                flow.request,
                rule.auth["server"],
                read_secret(rule.auth["usernameFile"]),
                read_secret(rule.auth["passwordFile"]),
            )
            return

        if rule.auth["type"] == "logins":
            flow.response = await asyncio.to_thread(
                logins.respond, flow.request, rule.auth
            )
            return

        if rule.auth["type"] == "claude":
            reason = model.refusal(flow.request)
            if reason:
                ctx.log.warn(f"broker refused a model call: {reason}")
                flow.response = mail.json_response(403, {"error": reason})
                return

        for name in STRIPPED_REQUEST_HEADERS:
            flow.request.headers.pop(name, None)
        flow.request.headers.update(await self.auth_headers(rule, flow))

    def responseheaders(self, flow: http.HTTPFlow):
        if not flow.response:
            return
        rule = self.rule_for(flow.request.host)
        if not rule:
            flow.response.stream = True
            return

        # After a UniFi 401, response() logs in again and replaces the response
        if rule.auth["type"] == "unifi" and flow.response.status_code == 401:
            return
        flow.response.stream = True
        self.finish_response(rule, flow.response)

    async def response(self, flow: http.HTTPFlow):
        rule = self.rule_for(flow.request.host)
        if not rule or not flow.response:
            return

        if rule.auth["type"] == "unifi" and flow.response.status_code == 401:
            rule.unifi_session = None
            flow.request.headers.update(await self.auth_headers(rule, flow))
            flow.response = await asyncio.to_thread(send_directly, rule, flow.request)
        self.finish_response(rule, flow.response)

        path = flow.request.path.split("?")[0]
        status = flow.response.status_code
        host = flow.request.host
        ctx.log.info(f"broker {host} {flow.request.method} {path} {status}")

    def finish_response(self, rule: Rule, response: http.Response):
        updated_token = response.headers.get("x-updated-csrf-token")
        if rule.auth["type"] == "unifi" and updated_token and rule.unifi_session:
            rule.unifi_session.csrf_token = updated_token
        for name in STRIPPED_RESPONSE_HEADERS:
            response.headers.pop(name, None)

    def websocket_message(self, flow: http.HTTPFlow):
        rule = self.rule_for(flow.request.host)
        if not rule or rule.auth["type"] != "home-assistant" or not flow.websocket:
            return

        message = flow.websocket.messages[-1]
        if not message.from_client or not message.is_text:
            return
        try:
            payload = json.loads(message.text)
        except ValueError:
            return
        if isinstance(payload, dict) and payload.get("type") == "auth":
            payload["access_token"] = read_secret(rule.auth["tokenFile"])
            message.text = json.dumps(payload)

    async def auth_headers(self, rule: Rule, flow: http.HTTPFlow) -> dict[str, str]:
        auth = rule.auth
        if auth["type"] in ("bearer", "claude", "home-assistant"):
            return {"authorization": f"Bearer {read_secret(auth['tokenFile'])}"}
        if auth["type"] == "basic":
            username = auth.get("username") or read_secret(auth["usernameFile"])
            password = read_secret(auth["passwordFile"])
            encoded = base64.b64encode(f"{username}:{password}".encode()).decode()
            return {"authorization": f"Basic {encoded}"}
        if auth["type"] == "enable-banking":
            token = enable_banking_token(
                read_secret(auth["applicationIdFile"]),
                read_secret(auth["privateKeyFile"]),
            )
            return {"authorization": f"Bearer {token}"}
        if auth["type"] == "google-service-account":
            async with self.login_lock:
                token = rule.google_token
                if not token or token.expires_at - time.time() < (
                    GOOGLE_TOKEN_REFRESH_MARGIN_SECONDS
                ):
                    rule.google_token = await asyncio.to_thread(
                        fetch_google_token,
                        read_secret(auth["keyFile"]),
                        auth["scopes"],
                    )
            return {"authorization": f"Bearer {rule.google_token.value}"}
        if auth["type"] == "github-app":
            token = await self.github_app_token(auth)
            if auth.get("scheme") == "basic":
                encoded = base64.b64encode(f"x-access-token:{token}".encode()).decode()
                return {"authorization": f"Basic {encoded}"}
            return {"authorization": f"Bearer {token}"}
        if auth["type"] == "unifi":
            async with self.login_lock:
                if not rule.unifi_session:
                    origin = f"{flow.request.scheme}://{flow.request.host}:{flow.request.port}"
                    rule.unifi_session = await asyncio.to_thread(
                        login_to_unifi, rule, origin
                    )
            return {
                "cookie": rule.unifi_session.cookie,
                "x-csrf-token": rule.unifi_session.csrf_token,
            }
        raise ValueError(f"Unknown auth type {auth['type']}")

    async def github_app_token(self, auth: dict) -> str:
        api_url = auth.get("apiUrl", GITHUB_API_URL)
        cache_key = (
            auth["clientIdFile"],
            auth["installationIdFile"],
            auth["privateKeyFile"],
            api_url,
        )
        async with self.login_lock:
            token = self.github_app_tokens.get(cache_key)
            if not token or token.expires_at - time.time() < (
                GITHUB_TOKEN_REFRESH_MARGIN_SECONDS
            ):
                token = await asyncio.to_thread(
                    fetch_github_app_token,
                    read_secret(auth["clientIdFile"]),
                    read_secret(auth["installationIdFile"]),
                    read_secret(auth["privateKeyFile"]),
                    api_url,
                )
                self.github_app_tokens[cache_key] = token
        return token.value


def not_allowed(host: str) -> http.Response:
    return http.Response.make(
        403,
        json.dumps({"error": f"{host} is not reachable through this broker"}),
        {"content-type": "application/json"},
    )


def host_pattern(host: str) -> str:
    return "^" + re.escape(host.lower()).replace(r"\*", "[^:]*") + r"(:\d+)?$"


def read_secret(path: str) -> str:
    with open(path) as secret_file:
        return secret_file.read().strip()


def enable_banking_token(application_id: str, private_key_pem: str) -> str:
    issued_at = int(time.time())
    header = {"typ": "JWT", "alg": "RS256", "kid": application_id}
    claims = {
        "iss": "enablebanking.com",
        "aud": "api.enablebanking.com",
        "iat": issued_at,
        "exp": issued_at + ENABLE_BANKING_TOKEN_LIFETIME_SECONDS,
    }
    signing_input = f"{base64url_json(header)}.{base64url_json(claims)}"
    signature = load_private_key(private_key_pem).sign(
        signing_input.encode(), padding.PKCS1v15(), hashes.SHA256()
    )
    return f"{signing_input}.{base64url(signature)}"


def fetch_google_token(key_json: str, scopes: list[str]) -> GoogleToken:
    key = json.loads(key_json)
    token_uri = key.get("token_uri", GOOGLE_TOKEN_URI)
    issued_at = int(time.time())
    header = {"typ": "JWT", "alg": "RS256", "kid": key["private_key_id"]}
    claims = {
        "iss": key["client_email"],
        "scope": " ".join(scopes),
        "aud": token_uri,
        "iat": issued_at,
        "exp": issued_at + GOOGLE_TOKEN_LIFETIME_SECONDS,
    }
    signing_input = f"{base64url_json(header)}.{base64url_json(claims)}"
    signature = load_private_key(key["private_key"]).sign(
        signing_input.encode(), padding.PKCS1v15(), hashes.SHA256()
    )
    body = urllib.parse.urlencode(
        {
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": f"{signing_input}.{base64url(signature)}",
        }
    ).encode()
    request = urllib.request.Request(
        token_uri,
        data=body,
        headers={"content-type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=LOGIN_TIMEOUT_SECONDS) as response:
        payload = json.load(response)
    return GoogleToken(
        value=payload["access_token"],
        expires_at=issued_at + payload.get("expires_in", GOOGLE_TOKEN_LIFETIME_SECONDS),
    )


def fetch_github_app_token(
    client_id: str, installation_id: str, private_key_pem: str, api_url: str
) -> GitHubAppToken:
    issued_at = int(time.time()) - GITHUB_APP_CLOCK_SKEW_SECONDS
    header = {"typ": "JWT", "alg": "RS256"}
    claims = {
        "iss": client_id,
        "iat": issued_at,
        "exp": issued_at + GITHUB_APP_JWT_LIFETIME_SECONDS,
    }
    signing_input = f"{base64url_json(header)}.{base64url_json(claims)}"
    signature = load_private_key(private_key_pem).sign(
        signing_input.encode(), padding.PKCS1v15(), hashes.SHA256()
    )
    request = urllib.request.Request(
        f"{api_url}/app/installations/{installation_id}/access_tokens",
        data=b"",
        headers={
            "accept": "application/vnd.github+json",
            "authorization": f"Bearer {signing_input}.{base64url(signature)}",
            "x-github-api-version": "2022-11-28",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=LOGIN_TIMEOUT_SECONDS) as response:
        payload = json.load(response)
    expires_at = datetime.fromisoformat(payload["expires_at"].replace("Z", "+00:00"))
    return GitHubAppToken(value=payload["token"], expires_at=expires_at.timestamp())


def load_private_key(pem: str):
    # 1Password fields can flatten the PEM onto one line, so decode the body directly
    body = re.sub(r"-----[A-Z ]+-----|\s", "", pem)
    return serialization.load_der_private_key(base64.b64decode(body), password=None)


def base64url_json(value: dict) -> str:
    return base64url(json.dumps(value, separators=(",", ":")).encode())


def base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def tls_context(rule: Rule) -> ssl.SSLContext:
    context = ssl.create_default_context()
    if rule.insecure_tls:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    return context


def login_to_unifi(rule: Rule, origin: str) -> UnifiSession:
    body = json.dumps(
        {
            "username": read_secret(rule.auth["usernameFile"]),
            "password": read_secret(rule.auth["passwordFile"]),
        }
    ).encode()
    request = urllib.request.Request(
        f"{origin}/api/auth/login",
        data=body,
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(
        request, context=tls_context(rule), timeout=LOGIN_TIMEOUT_SECONDS
    ) as response:
        cookies = response.headers.get_all("set-cookie") or []
        token_cookie = next(
            (cookie.split(";")[0] for cookie in cookies if cookie.startswith("TOKEN=")),
            None,
        )
        csrf_token = response.headers.get("x-csrf-token")
    if not token_cookie or not csrf_token:
        raise RuntimeError("UniFi login did not return a session")
    return UnifiSession(cookie=token_cookie, csrf_token=csrf_token)


def send_directly(rule: Rule, request: http.Request) -> http.Response:
    outgoing = urllib.request.Request(
        request.url,
        data=request.raw_content or None,
        headers={
            name: value
            for name, value in request.headers.items()
            if name.lower() != "host"
        },
        method=request.method,
    )
    try:
        with urllib.request.urlopen(
            outgoing, context=tls_context(rule), timeout=LOGIN_TIMEOUT_SECONDS
        ) as response:
            return http.Response.make(
                response.status, response.read(), forwardable(response.headers)
            )
    except urllib.error.HTTPError as error:
        return http.Response.make(error.code, error.read(), forwardable(error.headers))


def forwardable(headers) -> dict[str, str]:
    return {
        name: value
        for name, value in headers.items()
        if name.lower() not in ("connection", "content-length", "transfer-encoding")
    }


addons = (
    [CredentialBroker.from_file(CONFIG_PATH)] if os.path.exists(CONFIG_PATH) else []
)
