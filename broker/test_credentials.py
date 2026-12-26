import asyncio
import base64
import json
import re
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from mitmproxy import http
from mitmproxy.options import Options
from mitmproxy.proxy.context import Context
from mitmproxy.test import taddons, tflow
from mitmproxy.tls import TlsData
from mitmproxy.websocket import WebSocketData, WebSocketMessage
from wsproto.frame_protocol import Opcode

import mail
from credentials import CredentialBroker, Rule, host_pattern


@pytest.fixture
def secret(tmp_path):
    def write(name: str, value: str) -> str:
        path = tmp_path / name
        path.write_text(f"{value}\n")
        return str(path)

    return write


def make_flow(
    url: str, method: str = "GET", headers: dict | None = None
) -> http.HTTPFlow:
    flow = tflow.tflow()
    flow.request.method = method
    flow.request.url = url
    flow.request.headers.clear()
    flow.request.headers.update(headers or {})
    return flow


def run(broker: CredentialBroker, hook: str, flow: http.HTTPFlow):
    async def call():
        if hook == "request":
            await broker.requestheaders(flow)
        await getattr(broker, hook)(flow)

    with taddons.context(broker):
        asyncio.run(call())


def test_injects_bearer_and_strips_client_credentials(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="parsify.grafana.net",
                auth={"type": "bearer", "tokenFile": secret("grafana", "glc_real")},
            )
        ]
    )
    flow = make_flow(
        "https://parsify.grafana.net/api/search",
        headers={"authorization": "Bearer placeholder", "cookie": "a=b"},
    )

    run(broker, "request", flow)

    assert flow.request.headers["authorization"] == "Bearer glc_real"
    assert "cookie" not in flow.request.headers


@pytest.mark.parametrize("flatten", [False, True])
def test_signs_enable_banking_jwt(secret, flatten):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    broker = CredentialBroker(
        [
            Rule(
                host="api.enablebanking.com",
                auth={
                    "type": "enable-banking",
                    "applicationIdFile": secret("application-id", "app-123"),
                    "privateKeyFile": secret(
                        "private-key", pem.replace("\n", " ") if flatten else pem
                    ),
                },
            )
        ]
    )
    flow = make_flow(
        "https://api.enablebanking.com/aspsps",
        headers={"authorization": "Bearer placeholder"},
    )

    run(broker, "request", flow)

    scheme, token = flow.request.headers["authorization"].split(" ")
    header, claims, signature = token.split(".")
    private_key.public_key().verify(
        decode_base64url(signature),
        f"{header}.{claims}".encode(),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )
    assert scheme == "Bearer"
    assert json.loads(decode_base64url(header))["kid"] == "app-123"
    assert json.loads(decode_base64url(claims))["aud"] == "api.enablebanking.com"


def test_blocks_unlisted_hosts_when_configured(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="api.enablebanking.com",
                auth={"type": "bearer", "tokenFile": secret("bank", "real")},
            )
        ],
        block_unlisted=True,
    )
    tunnel = make_flow("https://attacker.example/", method="CONNECT")
    plain = make_flow("http://attacker.example/leak")
    onboarding = make_flow("http://mitm.it/cert/pem")
    onboarding.response = http.Response.make(200, b"ca")

    with taddons.context(broker):
        broker.http_connect(tunnel)
        asyncio.run(broker.request(plain))
        asyncio.run(broker.request(onboarding))

    assert tunnel.response.status_code == 403
    assert plain.response.status_code == 403
    assert onboarding.response.status_code == 200


def test_leaves_unlisted_hosts_untouched(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="api.github.com",
                auth={"type": "bearer", "tokenFile": secret("github", "ghp_real")},
            )
        ]
    )
    flow = make_flow("https://example.com/", headers={"authorization": "Bearer mine"})

    run(broker, "request", flow)

    assert flow.request.headers["authorization"] == "Bearer mine"


def test_ignores_a_spoofed_host_header(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="api.github.com",
                auth={"type": "bearer", "tokenFile": secret("github", "ghp_real")},
            )
        ]
    )
    flow = make_flow("http://attacker.example/", headers={"host": "api.github.com"})

    run(broker, "request", flow)

    assert "authorization" not in flow.request.headers


@pytest.mark.parametrize(
    ("target", "expected"),
    [
        ("https://api.github.com/user", "api.github.com"),
        ("http://api.github.com:8123/user", "api.github.com:8123"),
    ],
)
def test_sends_the_real_host_with_the_credentials(secret, target, expected):
    broker = CredentialBroker(
        [
            Rule(
                host="api.github.com",
                auth={"type": "bearer", "tokenFile": secret("github", "ghp_real")},
            )
        ]
    )
    flow = make_flow(target, headers={"host": "attacker.example"})

    run(broker, "request", flow)

    assert flow.request.headers["host"] == expected


def test_asks_the_upstream_for_the_real_server_name(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="api.github.com",
                auth={"type": "bearer", "tokenFile": secret("github", "ghp_real")},
            )
        ]
    )
    server = tflow.tserver_conn()
    server.address = ("api.github.com", 443)
    server.sni = "attacker.example"
    context = Context(tflow.tclient_conn(), Options())
    context.server = server

    broker.tls_start_server(TlsData(server, context))

    assert server.sni == "api.github.com"


def test_injects_basic_auth_for_wildcard_hosts(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="*.icloud.com",
                auth={
                    "type": "basic",
                    "usernameFile": secret("apple-id", "me@example.com"),
                    "passwordFile": secret("apple-password", "app-pass"),
                },
            )
        ]
    )
    flow = make_flow("https://p42-caldav.icloud.com/123/calendars/", method="PROPFIND")

    run(broker, "request", flow)

    expected = base64.b64encode(b"me@example.com:app-pass").decode()
    assert flow.request.headers["authorization"] == f"Basic {expected}"


def test_rejects_methods_outside_the_allowlist(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="10.10.10.1",
                methods=["GET", "POST"],
                auth={"type": "bearer", "tokenFile": secret("token", "real")},
            )
        ]
    )
    flow = make_flow(
        "https://10.10.10.1/proxy/network/api/s/default/rest/device/1", method="PUT"
    )

    run(broker, "request", flow)

    assert flow.response.status_code == 405
    assert not flow.request.stream


def test_rejects_paths_outside_the_allowlist(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="sheets.googleapis.com",
                paths=["/v4/spreadsheets/budget-id", "/v4/spreadsheets/budget-id/*"],
                auth={"type": "bearer", "tokenFile": secret("token", "real")},
            )
        ]
    )
    allowed = make_flow(
        "https://sheets.googleapis.com/v4/spreadsheets/budget-id/values/A1?x=1"
    )
    blocked = make_flow("https://sheets.googleapis.com/v4/spreadsheets/other-id")

    run(broker, "request", allowed)
    run(broker, "request", blocked)

    assert allowed.response is None
    assert allowed.request.headers["authorization"] == "Bearer real"
    assert blocked.response.status_code == 403
    assert "authorization" not in blocked.request.headers


@pytest.mark.parametrize(
    "path",
    [
        "/v4/spreadsheets/budget-id/../other-id",
        "/v4/spreadsheets/budget-id/%2E%2e/other-id",
        "/v4/spreadsheets/budget-id/..%2Fother-id",
        "/v4/spreadsheets/budget-id/..%5Cother-id",
        "/v4/spreadsheets/budget-id/%252e%252e/other-id",
        "/v4/spreadsheets/budget-id/./../other-id",
    ],
)
def test_rejects_paths_that_climb_out_of_the_allowlist(path):
    rule = Rule(
        host="sheets.googleapis.com", auth={}, paths=["/v4/spreadsheets/budget-id/*"]
    )
    assert not rule.allows_path(path)


def test_allows_dots_and_encoding_inside_a_path():
    rule = Rule(host="sheets.googleapis.com", auth={}, paths=["/v4/budget-id/*"])
    for path in ("/values/A1..B2", "/values/Koszty%20sta%C5%82e!A1:B2", "/v1.0/x"):
        assert rule.allows_path(f"/v4/budget-id{path}")


def test_google_service_account_exchanges_a_signed_jwt_and_caches_the_token(secret):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    assertions = []

    class TokenEndpoint(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["content-length"])).decode()
            form = dict(urllib.parse.parse_qsl(body))
            assertions.append(form["assertion"])
            payload = json.dumps(
                {"access_token": f"ya29.token-{len(assertions)}", "expires_in": 3599}
            ).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), TokenEndpoint)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    token_uri = f"http://127.0.0.1:{server.server_port}/token"
    key = {
        "type": "service_account",
        "private_key_id": "key-123",
        "private_key": pem,
        "client_email": "wicek@project.iam.gserviceaccount.com",
        "token_uri": token_uri,
    }
    broker = CredentialBroker(
        [
            Rule(
                host="sheets.googleapis.com",
                auth={
                    "type": "google-service-account",
                    "keyFile": secret("key", json.dumps(key)),
                    "scopes": ["https://www.googleapis.com/auth/spreadsheets"],
                },
            )
        ]
    )

    try:
        flows = [
            make_flow(
                "https://sheets.googleapis.com/v4/spreadsheets/id",
                headers={"authorization": "Bearer placeholder"},
            )
            for _ in range(2)
        ]
        for flow in flows:
            run(broker, "request", flow)
    finally:
        server.shutdown()

    assert len(assertions) == 1
    assert all(
        flow.request.headers["authorization"] == "Bearer ya29.token-1" for flow in flows
    )
    header, claims, signature = assertions[0].split(".")
    private_key.public_key().verify(
        decode_base64url(signature),
        f"{header}.{claims}".encode(),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )
    decoded_claims = json.loads(decode_base64url(claims))
    assert json.loads(decode_base64url(header))["kid"] == "key-123"
    assert decoded_claims["iss"] == "wicek@project.iam.gserviceaccount.com"
    assert decoded_claims["aud"] == token_uri
    assert decoded_claims["scope"] == "https://www.googleapis.com/auth/spreadsheets"


def test_github_app_mints_one_installation_token_for_bearer_and_basic_hosts(secret):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    ).decode()
    requests = []

    class InstallationTokenEndpoint(BaseHTTPRequestHandler):
        def do_POST(self):
            requests.append((self.path, self.headers["authorization"]))
            payload = json.dumps(
                {
                    "token": f"ghs_token-{len(requests)}",
                    "expires_at": "2999-01-01T00:00:00Z",
                }
            ).encode()
            self.send_response(201)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), InstallationTokenEndpoint)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    auth = {
        "type": "github-app",
        "clientIdFile": secret("client-id", "Iv23liExample"),
        "installationIdFile": secret("installation-id", "4242"),
        "privateKeyFile": secret("private-key", pem),
        "apiUrl": f"http://127.0.0.1:{server.server_port}",
    }
    broker = CredentialBroker(
        [
            Rule(host="api.github.com", auth=auth),
            Rule(host="github.com", auth={**auth, "scheme": "basic"}),
        ]
    )

    try:
        api_flow = make_flow(
            "https://api.github.com/repos/xxczaki/wicek",
            headers={"authorization": "Bearer injected-by-broker"},
        )
        git_flow = make_flow("https://github.com/xxczaki/wicek.git/info/refs")
        run(broker, "request", api_flow)
        run(broker, "request", git_flow)
    finally:
        server.shutdown()

    assert len(requests) == 1
    path, authorization = requests[0]
    assert path == "/app/installations/4242/access_tokens"
    assert api_flow.request.headers["authorization"] == "Bearer ghs_token-1"
    expected_basic = base64.b64encode(b"x-access-token:ghs_token-1").decode()
    assert git_flow.request.headers["authorization"] == f"Basic {expected_basic}"
    header, claims, signature = authorization.removeprefix("Bearer ").split(".")
    private_key.public_key().verify(
        decode_base64url(signature),
        f"{header}.{claims}".encode(),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )
    decoded_claims = json.loads(decode_base64url(claims))
    assert decoded_claims["iss"] == "Iv23liExample"
    assert decoded_claims["exp"] - decoded_claims["iat"] <= 600


def test_replaces_the_home_assistant_websocket_token(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="homeassistant.local",
                auth={"type": "home-assistant", "tokenFile": secret("ha", "ha_real")},
            )
        ]
    )
    flow = make_flow("http://homeassistant.local:8123/api/websocket")
    flow.websocket = WebSocketData()
    flow.websocket.messages.append(
        WebSocketMessage(
            Opcode.TEXT,
            True,
            json.dumps({"type": "auth", "access_token": "placeholder"}).encode(),
        )
    )

    with taddons.context(broker):
        broker.websocket_message(flow)

    assert json.loads(flow.websocket.messages[-1].text) == {
        "type": "auth",
        "access_token": "ha_real",
    }


def test_unifi_logs_in_reuses_the_session_and_logs_in_again_after_401(secret):
    logins = []

    class Controller(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            if self.path == "/api/auth/login":
                assert body == {"username": "wicek", "password": "hunter22"}
                logins.append(1)
                self.send_response(200)
                self.send_header(
                    "set-cookie", f"TOKEN=session-{len(logins)}; Path=/; HttpOnly"
                )
                self.send_header("x-csrf-token", f"csrf-{len(logins)}")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("x-updated-csrf-token", "rotated")
            self.end_headers()
            self.wfile.write(json.dumps({"cookie": self.headers["cookie"]}).encode())

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Controller)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_port}"

    broker = CredentialBroker(
        [
            Rule(
                host="127.0.0.1",
                auth={
                    "type": "unifi",
                    "usernameFile": secret("unifi-username", "wicek"),
                    "passwordFile": secret("unifi-password", "hunter22"),
                },
            )
        ]
    )

    first = make_flow(f"{origin}/proxy/network/api/s/default/stat/sta", method="POST")
    first.request.content = b"{}"
    run(broker, "request", first)
    assert first.request.headers["cookie"] == "TOKEN=session-1"
    assert first.request.headers["x-csrf-token"] == "csrf-1"

    first.response = http.Response.make(401)
    run(broker, "response", first)
    assert json.loads(first.response.content) == {"cookie": "TOKEN=session-2"}
    assert "x-updated-csrf-token" not in first.response.headers
    assert len(logins) == 2

    second = make_flow(f"{origin}/proxy/network/api/s/default/stat/device")
    run(broker, "request", second)
    assert second.request.headers["x-csrf-token"] == "rotated"
    assert len(logins) == 2
    server.shutdown()


def test_host_pattern_matches_wildcards_with_ports():
    pattern = re.compile(host_pattern("*.icloud.com"))
    assert pattern.match("p42-caldav.icloud.com:443")
    assert not pattern.match("icloud.com.evil.example:443")


@pytest.mark.parametrize(
    ("auth_type", "streamed"), [("bearer", True), ("claude", False)]
)
def test_streams_uploads_unless_the_broker_reads_the_body(secret, auth_type, streamed):
    broker = CredentialBroker(
        [
            Rule(
                host="api.example.com",
                auth={"type": auth_type, "tokenFile": secret("token", "real")},
            )
        ]
    )
    flow = make_flow("https://api.example.com/upload", method="POST")

    with taddons.context(broker):
        asyncio.run(broker.requestheaders(flow))

    assert flow.request.stream is streamed
    assert ("authorization" in flow.request.headers) is streamed


@pytest.mark.parametrize(
    ("auth_type", "status", "streamed"),
    [("unifi", 200, True), ("unifi", 401, False), ("bearer", 401, True)],
)
def test_streams_responses_except_an_expired_unifi_session(auth_type, status, streamed):
    broker = CredentialBroker([Rule(host="10.10.10.1", auth={"type": auth_type})])
    flow = make_flow("https://10.10.10.1/")
    flow.response = http.Response.make(status)

    with taddons.context(broker):
        broker.responseheaders(flow)

    assert flow.response.stream is streamed


def test_strips_response_headers_before_streaming(secret):
    broker = CredentialBroker(
        [
            Rule(
                host="homeassistant.local",
                auth={"type": "home-assistant", "tokenFile": secret("ha-sse", "real")},
            )
        ]
    )
    flow = make_flow("http://homeassistant.local:8123/mcp_server/sse")
    flow.response = http.Response.make(200, b"", {"set-cookie": "a=b"})

    with taddons.context(broker):
        broker.responseheaders(flow)

    assert flow.response.stream is True
    assert "set-cookie" not in flow.response.headers


def test_answers_imap_hosts_from_the_mail_gateway(secret, monkeypatch):
    calls = []

    def respond(request, server, username, password):
        calls.append((request.path, server, username, password))
        return http.Response.make(200, b"{}")

    monkeypatch.setattr(mail, "respond", respond)
    broker = CredentialBroker(
        [
            Rule(
                host="imap.broker",
                methods=["GET"],
                auth={
                    "type": "imap",
                    "server": "imap.mail.me.com",
                    "usernameFile": secret("mail-username", "me@icloud.com"),
                    "passwordFile": secret("mail-password", "app-pass"),
                },
            )
        ]
    )
    read = make_flow("http://imap.broker/search?from=alice")
    write = make_flow("http://imap.broker/message?uid=1", method="DELETE")

    run(broker, "request", read)
    run(broker, "request", write)

    assert read.response.status_code == 200
    assert calls == [
        ("/search?from=alice", "imap.mail.me.com", "me@icloud.com", "app-pass")
    ]
    assert write.response.status_code == 405


def decode_base64url(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
