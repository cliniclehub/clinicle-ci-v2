"""What be/ai/server/python-app/principal.ts signs, the Python verifier accepts, and reads the same way."""

from __future__ import annotations

import base64
import json
import secrets
import subprocess
from pathlib import Path

import pytest

from clinicle_app.core.principal import PrincipalError, PrincipalVerifier

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

PRINCIPAL_TS = Path(__file__).resolve().parents[4] / "be" / "ai" / "server" / "python-app" / "principal.ts"

SCRIPT = """
import { principalAuth, signInternalPrincipal, signPrincipal } from %s;
const [key, raw, internal] = process.argv.slice(1);
const { auth, ...claims } = JSON.parse(raw);
const sign = internal === "internal" ? signInternalPrincipal : signPrincipal;
process.stdout.write(sign(Buffer.from(key, "hex"), { ...claims, auth: principalAuth(auth) }));
"""


def node_sign(key: bytes, claims: dict[str, object], *, internal: bool = False) -> str:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    script = SCRIPT % json.dumps(PRINCIPAL_TS.as_uri())
    result = subprocess.run(
        [
            node,
            "--experimental-strip-types",
            "--no-warnings",
            "--input-type=module",
            "-e",
            script,
            key.hex(),
            json.dumps(claims),
            "internal" if internal else "forwarded",
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    return result.stdout


def test_a_loopback_principal_signed_in_node_verifies_in_python() -> None:
    key = secrets.token_bytes(32)
    claims: dict[str, object] = {
        "rid": "x-1",
        "iat": 1_732_406_400_000,
        "method": "GET",
        "path": "/api/python/health",
        "auth": {"kind": "loopback", "scopes": ["client"], "trust": "service"},
    }
    principal = PrincipalVerifier(key, clock_ms=lambda: 1_732_406_400_000).verify(
        node_sign(key, claims), "GET", "/api/python/health"
    )
    assert (principal.kind, principal.scopes, principal.trust, principal.request_id) == (
        "loopback",
        ("client",),
        "service",
        "x-1",
    )


def test_a_session_with_non_ascii_text_reads_the_same_on_both_sides() -> None:
    key = secrets.token_bytes(32)
    session = {
        "id": "s_9",
        "tokenHash": "0" * 64,
        "label": "هاتف",
        "scopes": ["client"],
        "createdAt": 1,
        "lastSeenAt": 1,
        "expiresAt": 2,
        "email": "مريم@example.test",
        "teamRole": "admin",
        "owner": "Zoë",
    }
    claims: dict[str, object] = {
        "rid": "x-2",
        "iat": 5,
        "method": "POST",
        "path": "/api/python/caf%C3%A9",
        "auth": {"kind": "session", "via": "bearer", "scopes": ["client"], "session": session},
    }
    header = node_sign(key, claims)
    principal = PrincipalVerifier(key, clock_ms=lambda: 5).verify(header, "POST", "/api/python/caf%C3%A9")
    assert principal.session is not None
    assert (principal.session.email, principal.session.owner, principal.session.team_role) == (
        "مريم@example.test",
        "Zoë",
        "admin",
    )
    # The token hash and label never cross: principalAuth leaves them out.
    payload = header.split(".")[1]
    sent = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    assert set(sent["auth"]["session"]) == {"id", "email", "teamRole", "owner"}


def test_a_node_principal_is_bound_to_its_key() -> None:
    claims: dict[str, object] = {
        "rid": "x-3",
        "iat": 5,
        "method": "GET",
        "path": "/p",
        "auth": {"kind": "loopback", "scopes": ["admin"]},
    }
    header = node_sign(secrets.token_bytes(32), claims)
    with pytest.raises(PrincipalError, match="signature"):
        PrincipalVerifier(secrets.token_bytes(32), clock_ms=lambda: 5).verify(header, "GET", "/p")


def test_the_servers_own_principal_verifies_as_its_own_and_a_forwarded_one_never_does() -> None:
    """shadow.ts and the liveness ping sign under `s1.` (signInternalPrincipal); forward.ts under `v1.`. The app reads
    the first as the server's own call and the second never, though both are loopback with service trust."""
    key = secrets.token_bytes(32)
    claims: dict[str, object] = {
        "rid": "x-4",
        "iat": 5,
        "method": "POST",
        "path": "/internal/shadow/redact",
        "auth": {"kind": "loopback", "scopes": ["admin"], "trust": "service"},
    }
    verifier = PrincipalVerifier(key, clock_ms=lambda: 5)
    own = node_sign(key, claims, internal=True)
    assert own.startswith("s1.")
    assert verifier.verify(own, "POST", "/internal/shadow/redact").internal is True
    forwarded = node_sign(key, {**claims, "rid": "x-5"})
    assert forwarded.startswith("v1.")
    assert verifier.verify(forwarded, "POST", "/internal/shadow/redact").internal is False
    # The prefix is signed: the server's own header under the forwarding's prefix does not verify.
    with pytest.raises(PrincipalError, match="signature"):
        verifier.verify(
            "v1." + node_sign(key, {**claims, "rid": "x-6"}, internal=True).split(".", 1)[1],
            "POST",
            "/internal/shadow/redact",
        )
