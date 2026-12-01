"""Cognito sign-in and signed session cookies for the hosted (cloud) mode.

Standard library only, so the wake-up Lambda in infra/ can ship this same file and accept the same cookies."""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.parse
import urllib.request

COOKIE = "amilooking_session"
STATE_COOKIE = "amilooking_oauth"
SESSION_DAYS = 30


class Config:
    """Runtime settings. Values come from the environment, or from SSM Parameter Store under
    AMILOOKING_SSM_PREFIX (e.g. /amilooking/), which is how both the server and the Lambda get them."""

    KEYS = ("public_url", "cognito_domain", "client_id", "client_secret", "session_secret", "origin_secret",
            "media_bucket", "instance_id")

    def __init__(self, values: dict):
        for k in self.KEYS:
            setattr(self, k, values.get(k, ""))
        self.public_url = self.public_url.rstrip("/")

    @classmethod
    def load(cls) -> "Config":
        values = {k: os.environ.get(f"AMILOOKING_{k.upper()}", "") for k in cls.KEYS}
        prefix = os.environ.get("AMILOOKING_SSM_PREFIX")
        if prefix:
            import boto3
            ssm = boto3.client("ssm")
            names = [prefix.rstrip("/") + "/" + k for k in cls.KEYS if not values[k]]
            for i in range(0, len(names), 10):
                for p in ssm.get_parameters(Names=names[i:i + 10], WithDecryption=True)["Parameters"]:
                    values[p["Name"].rsplit("/", 1)[1]] = p["Value"]
        return cls(values)

    @property
    def redirect_uri(self) -> str:
        return f"{self.public_url}/auth/callback"


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _sign(secret: str, payload: str) -> str:
    return _b64(hmac.new(secret.encode(), payload.encode(), hashlib.sha256).digest())


def make_session(cfg: Config, sub: str, email: str) -> str:
    payload = _b64(json.dumps({"sub": sub, "email": email, "exp": int(time.time()) + SESSION_DAYS * 86400}).encode())
    return f"{payload}.{_sign(cfg.session_secret, payload)}"


def read_session(cfg: Config, value: str | None) -> dict | None:
    if not value or "." not in value or not cfg.session_secret:
        return None
    payload, sig = value.rsplit(".", 1)
    if not hmac.compare_digest(sig, _sign(cfg.session_secret, payload)):
        return None
    try:
        data = json.loads(_unb64(payload))
    except ValueError:
        return None
    return data if data.get("exp", 0) > time.time() and data.get("sub") else None


def session_cookie(cfg: Config, value: str, max_age: int = SESSION_DAYS * 86400) -> str:
    return f"{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Lax"


def parse_cookies(header: str | None) -> dict:
    out = {}
    for part in (header or "").split(";"):
        if "=" in part:
            k, v = part.strip().split("=", 1)
            out[k] = v
    return out


def login_redirect(cfg: Config, next_path: str = "/") -> tuple[str, str]:
    """Returns (Cognito authorize URL, Set-Cookie header holding the state and PKCE verifier)."""
    state, verifier = secrets.token_urlsafe(16), secrets.token_urlsafe(48)
    challenge = _b64(hashlib.sha256(verifier.encode()).digest())
    if not next_path.startswith("/") or next_path.startswith("//"):
        next_path = "/"
    q = urllib.parse.urlencode({"response_type": "code", "client_id": cfg.client_id, "redirect_uri": cfg.redirect_uri,
                                "scope": "openid email", "state": state, "code_challenge": challenge,
                                "code_challenge_method": "S256"})
    blob = _b64(json.dumps({"s": state, "v": verifier, "n": next_path}).encode())
    cookie = f"{STATE_COOKIE}={blob}.{_sign(cfg.session_secret, blob)}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax"
    return f"https://{cfg.cognito_domain}/oauth2/authorize?{q}", cookie


class AuthError(Exception):
    pass


def finish_login(cfg: Config, code: str, state: str, state_cookie: str | None) -> tuple[dict, str]:
    """Exchanges the authorization code. Returns ({sub, email}, path to go back to)."""
    if not state_cookie or "." not in state_cookie:
        raise AuthError("Sign-in expired. Please try again.")
    blob, sig = state_cookie.rsplit(".", 1)
    if not hmac.compare_digest(sig, _sign(cfg.session_secret, blob)):
        raise AuthError("Sign-in state is invalid. Please try again.")
    st = json.loads(_unb64(blob))
    if not hmac.compare_digest(st["s"], state or ""):
        raise AuthError("Sign-in state doesn't match. Please try again.")
    body = urllib.parse.urlencode({"grant_type": "authorization_code", "client_id": cfg.client_id, "code": code,
                                   "redirect_uri": cfg.redirect_uri, "code_verifier": st["v"]}).encode()
    basic = base64.b64encode(f"{cfg.client_id}:{cfg.client_secret}".encode()).decode()
    req = urllib.request.Request(f"https://{cfg.cognito_domain}/oauth2/token", data=body, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded", "Authorization": f"Basic {basic}"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            tokens = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise AuthError(f"Sign-in failed: {e.read().decode(errors='replace')[:200]}")
    # The ID token comes straight from Cognito's token endpoint over TLS, authenticated with the client
    # secret, so its signature doesn't need checking (OpenID Connect Core 3.1.3.7).
    claims = json.loads(_unb64(tokens["id_token"].split(".")[1]))
    if claims.get("aud") != cfg.client_id:
        raise AuthError("Sign-in token is for a different app.")
    return {"sub": claims["sub"], "email": claims.get("email", "")}, st.get("n") or "/"


def logout_url(cfg: Config) -> str:
    q = urllib.parse.urlencode({"client_id": cfg.client_id, "logout_uri": f"{cfg.public_url}/auth/signed-out"})
    return f"https://{cfg.cognito_domain}/logout?{q}"
