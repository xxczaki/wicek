from datetime import UTC, datetime, timedelta

import pytest
from mitmproxy.test import tflow

import logins
import mail

ITEM = {
    "id": "abc123",
    "title": "Check24",
    "urls": [{"href": "https://www.check24.de/login"}, {"href": "check24.com"}],
    "fields": [
        {"purpose": "USERNAME", "value": "me@example.com"},
        {"purpose": "PASSWORD", "value": 'p&ss "w"'},
        {
            "type": "OTP",
            "label": "one-time password",
            "value": "otpauth://totp/Check24?secret=JBSWY3DPEHPK3PXP",
            "totp": "042137",
        },
    ],
}
AUTH = {
    "vault": "Wicek Logins",
    "tokenFile": "/unused",
    "mailServer": "imap.example.com",
    "mailUsernameFile": "/unused",
    "mailPasswordFile": "/unused",
}


@pytest.fixture(autouse=True)
def one_password(monkeypatch):
    monkeypatch.setattr(logins, "_cache", {})
    calls = []

    def run_op(auth, *args):
        calls.append(args)
        return [ITEM] if args[:2] == ("item", "list") else ITEM

    monkeypatch.setattr(logins, "run_op", run_op)
    return calls


def login_request(host: str, content_type: str, body: bytes):
    flow = tflow.tflow()
    flow.request.method = "POST"
    flow.request.url = f"https://{host}/session"
    flow.request.headers.clear()
    flow.request.headers["content-type"] = content_type
    flow.request.content = body
    return flow.request


@pytest.mark.parametrize(
    ("content_type", "body", "expected"),
    [
        (
            "application/x-www-form-urlencoded",
            b"u=WICEK_LOGIN_abc123_USERNAME%40wicek.invalid&p=WICEK_LOGIN_abc123_PASSWORD",
            b"u=me%40example.com&p=p%26ss+%22w%22",
        ),
        (
            "application/json",
            b'{"u":"wicek_login_abc123_username@wicek.invalid","p":"WICEK_LOGIN_abc123_PASSWORD"}',
            b'{"u":"me@example.com","p":"p&ss \\"w\\""}',
        ),
    ],
)
def test_fills_placeholders_on_the_items_domains(content_type, body, expected):
    request = login_request("accounts.check24.com", content_type, body)

    logins.fill_placeholders(request, AUTH)

    assert request.content == expected


def test_leaves_placeholders_for_other_domains(one_password):
    body = b"p=WICEK_LOGIN_abc123_PASSWORD"
    request = login_request(
        "check24.de.evil.example", "application/x-www-form-urlencoded", body
    )
    unrelated = login_request("example.com", "text/plain", b"hello")

    logins.fill_placeholders(request, AUTH)
    logins.fill_placeholders(unrelated, AUTH)

    assert request.content == body
    assert one_password == [("item", "get", "abc123")]


@pytest.mark.parametrize(
    ("saved", "host", "allowed"),
    [
        ("app.canny.io", "canny.io", True),
        ("app.canny.io", "auth.canny.io", True),
        ("canny.io", "APP.canny.io", True),
        ("shop.example.co.uk", "example.co.uk", True),
        ("example.co.uk", "other.co.uk", False),
        ("canny.io", "canny.io.evil.example", False),
        ("canny.io", "evilcanny.io", False),
        ("me.github.io", "other.github.io", False),
        ("github.io", "other.github.io", False),
        ("10.10.10.10", "10.10.10.10", True),
        ("10.10.10.10", "9.9.10.10", False),
    ],
)
def test_matches_the_whole_website_like_1password(saved, host, allowed):
    assert logins.is_allowed({saved}, host) is allowed


def test_lists_the_website_next_to_the_saved_domain(monkeypatch):
    item = {**ITEM, "urls": [{"href": "https://app.canny.io/login"}]}
    monkeypatch.setattr(logins, "run_op", lambda auth, *args: [item])

    [login] = logins.list_logins(AUTH)

    assert login["domains"] == ["app.canny.io"]
    assert login["sites"] == ["canny.io"]


def test_quota_checks_the_configured_service_account(monkeypatch):
    usage = [{"type": "account", "remaining": 0, "reset": 120}]

    def quota(auth, *args):
        assert auth == AUTH
        assert args == ("service-account", "ratelimit")
        return usage

    monkeypatch.setattr(logins, "run_op", quota)
    request = tflow.tflow().request
    request.method = "GET"
    request.url = "http://logins.broker/quota"
    assert logins.respond(request, AUTH).json() == {"limits": usage}


def test_lists_logins_without_values():
    [login] = logins.list_logins(AUTH)

    assert login == {
        "item": "abc123",
        "title": "Check24",
        "domains": ["check24.com", "check24.de"],
        "sites": ["check24.com", "check24.de"],
        "placeholders": {
            "username": "WICEK_LOGIN_abc123_USERNAME@wicek.invalid",
            "password": "WICEK_LOGIN_abc123_PASSWORD",
        },
    }


def test_returns_the_current_authenticator_code():
    assert logins.login_otp(AUTH, "abc123") == {"code": "042137"}


def test_refuses_authenticator_codes_for_bad_or_missing_items(monkeypatch):
    with pytest.raises(logins.LoginError) as invalid:
        logins.login_otp(AUTH, "../list")
    assert invalid.value.status == 400

    without_otp = {**ITEM, "fields": ITEM["fields"][:2]}
    monkeypatch.setattr(logins, "run_op", lambda auth, *args: without_otp)
    with pytest.raises(logins.LoginError) as missing:
        logins.login_otp(AUTH, "abc123")
    assert missing.value.status == 404


def test_returns_codes_from_recent_mail_by_the_items_domain(monkeypatch):
    now = datetime.now(UTC)
    messages = [
        {"uid": 3, "from": "Evil <x@evil.example>", "subject": "Code 111111"},
        {"uid": 2, "from": "CHECK24 <noreply@mail.check24.de>", "subject": "Code"},
        {"uid": 1, "from": "noreply@check24.de", "subject": "Code 999999"},
    ]
    for index, message in enumerate(messages):
        message["date"] = (now - timedelta(minutes=index * 20)).isoformat()
    messages[1]["date"] = (now - timedelta(minutes=2)).isoformat()

    class Mailbox:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def login(self, username, password):
            pass

    monkeypatch.setattr(logins, "read", lambda path: "secret")
    monkeypatch.setattr(mail, "connect", lambda server: Mailbox())
    monkeypatch.setattr(
        mail,
        "search_messages",
        lambda mailbox, params: {"total": 3, "messages": messages},
    )
    monkeypatch.setattr(
        mail,
        "read_message",
        lambda mailbox, params: {
            "text": f"Your code: 482913\n© {now.year} CHECK24, Tel. 089 1234"
        },
    )

    result = logins.login_codes(AUTH, "abc123")

    assert result["codes"] == ["482913", "1234"]
    with pytest.raises(logins.LoginError):
        logins.login_codes(AUTH, "../vault")


FILE_ITEM = {
    "id": "elster1",
    "title": "ELSTER",
    "urls": [{"href": "https://www.elster.de/eportal/login/softpse"}],
    "files": [{"id": "file1", "name": "elster.pfx"}],
    "fields": [{"purpose": "PASSWORD", "value": "secret"}],
}


@pytest.fixture
def file_login(monkeypatch):
    monkeypatch.setattr(
        logins,
        "run_op",
        lambda auth, *args: (
            [ITEM, FILE_ITEM] if args[:2] == ("item", "list") else FILE_ITEM
        ),
    )
    monkeypatch.setattr(logins, "read_file", lambda auth, item, file: b"\x30\x82pfx")


@pytest.mark.parametrize(
    "url",
    [
        "https://www.elster.de/eportal/login/softpse",
        "https://www.elster.de/eportal/login/softpse/step?x=1",
    ],
)
def test_attaches_the_login_file_on_its_login_page(file_login, url):
    assert logins.login_file(AUTH, url) == {"name": "elster.pfx", "data": "MIJwZng="}


@pytest.mark.parametrize(
    "url",
    [
        "https://www.elster.de/eportal/belegnachreichung",
        "https://www.elster.de/eportal/login/softpsex",
        "https://evil.example/eportal/login/softpse",
        "http://www.elster.de/eportal/login/softpse",
    ],
)
def test_refuses_the_login_file_elsewhere(file_login, url):
    with pytest.raises(logins.LoginError):
        logins.login_file(AUTH, url)


def test_never_attaches_files_by_domain_alone(monkeypatch):
    item = {**FILE_ITEM, "urls": [{"href": "https://www.elster.de"}]}
    monkeypatch.setattr(
        logins,
        "run_op",
        lambda auth, *args: [item] if args[:2] == ("item", "list") else item,
    )
    with pytest.raises(logins.LoginError):
        logins.login_file(AUTH, "https://www.elster.de/eportal/login/softpse")


def test_cache_reuses_fills_but_not_otp_or_expired_items(one_password, monkeypatch):
    url = "https://check24.de"
    logins.fill_value(AUTH, "WICEK_LOGIN_abc123_USERNAME@wicek.invalid", url)
    logins.fill_value(AUTH, "WICEK_LOGIN_abc123_PASSWORD", url)
    with pytest.raises(logins.LoginError):
        logins.fill_value(AUTH, "WICEK_LOGIN_abc123_PASSWORD", "https://evil.example")
    assert len(one_password) == 1
    logins.login_otp(AUTH, "abc123")
    assert len(one_password) == 2
    monkeypatch.setattr(logins.time, "monotonic", lambda: float("inf"))
    logins.fill_value(AUTH, "WICEK_LOGIN_abc123_PASSWORD", url)
    assert len(one_password) == 3


def test_cache_is_scoped_to_the_vault(one_password):
    logins.list_logins(AUTH)
    logins.list_logins(AUTH)
    logins.list_logins({**AUTH, "vault": "other"})
    assert len(one_password) == 2


def test_inventory_survives_fills_and_expires_independently(one_password, monkeypatch):
    now = 0
    monkeypatch.setattr(logins.time, "monotonic", lambda: now)
    inventory = logins.list_logins(AUTH)
    logins.cached_item(AUTH, "abc123")
    now = 31
    assert logins.list_logins(AUTH) == inventory
    logins.cached_item(AUTH, "abc123")
    now = 600
    logins.list_logins(AUTH)
    assert one_password == [
        ("item", "list", "--categories", "Login"),
        ("item", "get", "abc123"),
        ("item", "get", "abc123"),
        ("item", "list", "--categories", "Login"),
    ]
