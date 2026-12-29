import asyncio
import base64
import fnmatch
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

import jwt
from cryptography.hazmat.primitives import serialization
from mitmproxy import ctx, http, tls
from mitmproxy.net.http import url
from OpenSSL import SSL

import model

CONFIG_PATH = os.environ.get("BROKER_CONFIG", "/etc/broker/config.json")
LOGIN_TIMEOUT_SECONDS = 15
LOGGED_ERROR_BYTES = 1000
ENABLE_BANKING_TOKEN_LIFETIME_SECONDS = 3600
GOOGLE_TOKEN_LIFETIME_SECONDS = 3600
GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token"
GOOGLE_STS_URL = "https://sts.googleapis.com/v1/token"
GOOGLE_IAM_CREDENTIALS_URL = "https://iamcredentials.googleapis.com/v1"
GOOGLE_IAM_SCOPE = "https://www.googleapis.com/auth/iam"
GITHUB_API_URL = "https://api.github.com"
GITHUB_APP_JWT_LIFETIME_SECONDS = 540
GITHUB_APP_CLOCK_SKEW_SECONDS = 60
TOKEN_REFRESH_MARGIN_SECONDS = 300

STRIPPED_REQUEST_HEADERS = (
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-api-key",
    "x-csrf-token",
)
STRIPPED_RESPONSE_HEADERS = ("set-cookie", "x-csrf-token")

# These read the request body. Requests with any other auth type are streamed.
BUFFERED_AUTH_TYPES = ("claude",)


@dataclass
class AccessToken:
    value: str
    expires_at: float


@dataclass
class Rule:
    host: str
    auth: dict
    methods: list[str] | None = None
    paths: list[str] | None = None
    insecure_tls: bool = False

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
        self.token_lock = asyncio.Lock()
        self.tokens: dict[str, AccessToken] = {}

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
            flow.response = json_error(
                405, f"{flow.request.method} is not allowed on {rule.host}"
            )
            return

        if not rule.allows_path(flow.request.path.split("?")[0]):
            flow.response = json_error(403, f"This path is not allowed on {rule.host}")
            return

        if rule.auth["type"] == "claude":
            reason = model.refusal(flow.request)
            if reason:
                ctx.log.warn(f"broker refused a model call: {reason}")
                flow.response = json_error(403, reason)
                return

        for name in STRIPPED_REQUEST_HEADERS:
            flow.request.headers.pop(name, None)
        flow.request.headers.update(await self.auth_headers(rule))

    def responseheaders(self, flow: http.HTTPFlow):
        if not flow.response:
            return
        flow.response.stream = True
        if self.rule_for(flow.request.host):
            for name in STRIPPED_RESPONSE_HEADERS:
                flow.response.headers.pop(name, None)

    async def response(self, flow: http.HTTPFlow):
        if not self.rule_for(flow.request.host) or not flow.response:
            return
        path = flow.request.path.split("?")[0]
        status = flow.response.status_code
        host = flow.request.host
        ctx.log.info(f"broker {host} {flow.request.method} {path} {status}")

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

    async def auth_headers(self, rule: Rule) -> dict[str, str]:
        auth = rule.auth
        if auth["type"] in ("bearer", "claude", "home-assistant"):
            return {"authorization": f"Bearer {read_secret(auth['tokenFile'])}"}
        if auth["type"] == "api-key":
            return {"x-api-key": read_secret(auth["tokenFile"])}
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
            token = await self.cached_token(auth, fetch_google_token)
            return {"authorization": f"Bearer {token}"}
        if auth["type"] == "google-workload-identity":
            token = await self.cached_token(auth, fetch_google_federated_token)
            return {"authorization": f"Bearer {token}"}
        if auth["type"] == "github-app":
            token = await self.cached_token(auth, fetch_github_app_token)
            if auth.get("scheme") == "basic":
                encoded = base64.b64encode(f"x-access-token:{token}".encode()).decode()
                return {"authorization": f"Basic {encoded}"}
            return {"authorization": f"Bearer {token}"}
        raise ValueError(f"Unknown auth type {auth['type']}")

    async def cached_token(
        self, auth: dict, fetch: Callable[[dict], AccessToken]
    ) -> str:
        # Hosts that differ only in how they send the token share it
        key = json.dumps({**auth, "scheme": None}, sort_keys=True)
        async with self.token_lock:
            token = self.tokens.get(key)
            if not token or token.expires_at - time.time() < (
                TOKEN_REFRESH_MARGIN_SECONDS
            ):
                token = self.tokens[key] = await asyncio.to_thread(fetch, auth)
        return token.value


def not_allowed(host: str) -> http.Response:
    return json_error(403, f"{host} is not reachable through this broker")


def json_error(status: int, message: str) -> http.Response:
    return http.Response.make(
        status,
        json.dumps({"error": message}),
        {"content-type": "application/json"},
    )


def host_pattern(host: str) -> str:
    return "^" + re.escape(host.lower()).replace(r"\*", "[^:]*") + r"(:\d+)?$"


def read_secret(path: str) -> str:
    with open(path) as secret_file:
        return secret_file.read().strip()


def enable_banking_token(application_id: str, private_key_pem: str) -> str:
    issued_at = int(time.time())
    return jwt.encode(
        {
            "iss": "enablebanking.com",
            "aud": "api.enablebanking.com",
            "iat": issued_at,
            "exp": issued_at + ENABLE_BANKING_TOKEN_LIFETIME_SECONDS,
        },
        load_private_key(private_key_pem),
        algorithm="RS256",
        headers={"kid": application_id},
    )


def fetch_google_token(auth: dict) -> AccessToken:
    key = json.loads(read_secret(auth["keyFile"]))
    token_uri = key.get("token_uri", GOOGLE_TOKEN_URI)
    issued_at = int(time.time())
    assertion = jwt.encode(
        {
            "iss": key["client_email"],
            "scope": " ".join(auth["scopes"]),
            "aud": token_uri,
            "iat": issued_at,
            "exp": issued_at + GOOGLE_TOKEN_LIFETIME_SECONDS,
        },
        load_private_key(key["private_key"]),
        algorithm="RS256",
        headers={"kid": key["private_key_id"]},
    )
    form = {
        "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
        "assertion": assertion,
    }
    payload = post(token_uri, urllib.parse.urlencode(form).encode())
    return AccessToken(
        value=payload["access_token"],
        expires_at=issued_at + payload.get("expires_in", GOOGLE_TOKEN_LIFETIME_SECONDS),
    )


def fetch_google_federated_token(auth: dict) -> AccessToken:
    federated = post_json(
        GOOGLE_STS_URL,
        {
            "grantType": "urn:ietf:params:oauth:grant-type:token-exchange",
            "audience": auth["audience"],
            "scope": GOOGLE_IAM_SCOPE,
            "requestedTokenType": "urn:ietf:params:oauth:token-type:access_token",
            "subjectTokenType": "urn:ietf:params:oauth:token-type:jwt",
            "subjectToken": read_secret(auth["tokenFile"]),
        },
    )
    payload = post_json(
        f"{GOOGLE_IAM_CREDENTIALS_URL}/projects/-/serviceAccounts/"
        f"{auth['serviceAccount']}:generateAccessToken",
        {
            "scope": auth["scopes"],
            "lifetime": f"{GOOGLE_TOKEN_LIFETIME_SECONDS}s",
        },
        headers={"authorization": f"Bearer {federated['access_token']}"},
    )
    return AccessToken(
        value=payload["accessToken"],
        expires_at=datetime.fromisoformat(payload["expireTime"]).timestamp(),
    )


def fetch_github_app_token(auth: dict) -> AccessToken:
    api_url = auth.get("apiUrl", GITHUB_API_URL)
    installation_id = read_secret(auth["installationIdFile"])
    issued_at = int(time.time()) - GITHUB_APP_CLOCK_SKEW_SECONDS
    app_token = jwt.encode(
        {
            "iss": read_secret(auth["clientIdFile"]),
            "iat": issued_at,
            "exp": issued_at + GITHUB_APP_JWT_LIFETIME_SECONDS,
        },
        load_private_key(read_secret(auth["privateKeyFile"])),
        algorithm="RS256",
    )
    payload = post(
        f"{api_url}/app/installations/{installation_id}/access_tokens",
        headers={
            "accept": "application/vnd.github+json",
            "authorization": f"Bearer {app_token}",
            "x-github-api-version": "2022-11-28",
        },
    )
    return AccessToken(
        value=payload["token"],
        expires_at=datetime.fromisoformat(payload["expires_at"]).timestamp(),
    )


def post(address: str, body: bytes = b"", headers: dict[str, str] | None = None):
    request = urllib.request.Request(address, data=body, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=LOGIN_TIMEOUT_SECONDS) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        reason = error.read(LOGGED_ERROR_BYTES).decode(errors="replace")
        raise RuntimeError(f"{address} returned {error.code}: {reason}") from None


def post_json(address: str, body: dict, headers: dict[str, str] | None = None):
    return post(
        address,
        json.dumps(body).encode(),
        {"content-type": "application/json", **(headers or {})},
    )


def load_private_key(pem: str):
    # 1Password fields can flatten the PEM onto one line, so decode the body directly
    body = re.sub(r"-----[A-Z ]+-----|\s", "", pem)
    return serialization.load_der_private_key(base64.b64decode(body), password=None)


addons = (
    [CredentialBroker.from_file(CONFIG_PATH)] if os.path.exists(CONFIG_PATH) else []
)
