"""CloudFront's fallback origin while the GPU server is stopped. Handles sign-in (sharing cloud_auth with the
app, so the cookie works on both), starts the instance for signed-in users, and shows a "waking up" page."""
import json

import boto3

import cloud_auth

_cfg = None
ec2 = boto3.client("ec2")


def cfg():
    global _cfg
    if _cfg is None:
        _cfg = cloud_auth.Config.load()
    return _cfg


def resp(status, body, ctype="text/html; charset=utf-8", headers=None, cookies=None):
    return {"statusCode": status, "headers": {"Content-Type": ctype, "Cache-Control": "no-store", **(headers or {})},
            "cookies": cookies or [], "body": body if isinstance(body, str) else json.dumps(body)}


def state():
    r = ec2.describe_instances(InstanceIds=[cfg().instance_id])
    return r["Reservations"][0]["Instances"][0]["State"]["Name"]


PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>amilooking is waking up</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#111316;color:#e6e8eb;
font:15px/1.5 -apple-system,BlinkMacSystemFont,"Inter",sans-serif}.card{max-width:440px;padding:32px;text-align:center}
.brand{font-weight:700;font-size:22px;margin-bottom:18px}.brand b{color:#3ddc84}.dim{color:#9aa1ab;font-size:13px}
a.btn{display:inline-block;margin-top:18px;background:#5b9dff;color:#fff;padding:9px 18px;border-radius:7px;text-decoration:none;font-weight:600}
.bar{height:4px;background:#1f232a;border-radius:2px;overflow:hidden;margin:22px 0 10px}.bar i{display:block;height:100%;width:0;background:#3ddc84;transition:width 1s linear}
</style></head><body><div class="card"><div class="brand">am<b>i</b>looking</div>__BODY__</div></body></html>"""

SIGNIN = """<p>The amilooking server sleeps when nobody's using it, to save money.</p>
<a class="btn" href="/auth/login?next=__NEXT__">Sign in to wake it up</a>
<p class="dim">Use the account your team admin set up for you.</p>"""

WAKING = """<p id="msg">Waking up the server. This takes about 2 to 4 minutes.</p>
<div class="bar"><i id="bar"></i></div><p class="dim" id="sub">You can leave this tab open; it will load by itself.</p>
<script>
const t0 = Date.now(), EXPECT = 210;
async function wake() { try { const r = await fetch('/__wake', {cache: 'no-store'}); const j = await r.json();
  if (j.state === 'stopping') document.getElementById('sub').textContent = 'The server is just finishing shutting down; it will start again right after.'; } catch (e) {} }
async function check() {
  const s = (Date.now() - t0) / 1000;
  document.getElementById('bar').style.width = Math.min(95, s / EXPECT * 100) + '%';
  if (s > EXPECT * 2) document.getElementById('sub').textContent = 'This is taking longer than usual. If it doesn\\'t load in a few minutes, tell your amilooking admin.';
  try { const r = await fetch('/healthz', {cache: 'no-store'}); const j = await r.json(); if (j.app === 'amilooking') return location.reload(); } catch (e) {}
  setTimeout(check, 4000);
}
wake(); setInterval(wake, 20000); check();
</script>"""


def handler(event, context):
    c = cfg()
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    if c.origin_secret and headers.get("x-origin-secret") != c.origin_secret:
        return resp(403, "Forbidden", "text/plain")
    path = event.get("rawPath", "/")
    q = event.get("queryStringParameters") or {}
    cookies = cloud_auth.parse_cookies("; ".join(event.get("cookies") or []))
    user = cloud_auth.read_session(c, cookies.get(cloud_auth.COOKIE))

    if path == "/auth/login":
        url, cookie = cloud_auth.login_redirect(c, q.get("next", "/"))
        return resp(302, "", headers={"Location": url}, cookies=[cookie])
    if path == "/auth/callback":
        try:
            u, nxt = cloud_auth.finish_login(c, q.get("code", ""), q.get("state", ""), cookies.get(cloud_auth.STATE_COOKIE))
        except cloud_auth.AuthError as e:
            return resp(400, PAGE.replace("__BODY__", f"<p>{e}</p><a class='btn' href='/auth/login'>Sign in</a>"))
        return resp(302, "", headers={"Location": nxt},
                    cookies=[cloud_auth.session_cookie(c, cloud_auth.make_session(c, u["sub"], u["email"]))])
    if path == "/auth/signed-out":
        return resp(200, PAGE.replace("__BODY__", "<p>You're signed out.</p><a class='btn' href='/auth/login'>Sign in again</a>"))
    if path == "/auth/logout":
        return resp(302, "", headers={"Location": cloud_auth.logout_url(c)}, cookies=[cloud_auth.session_cookie(c, "", 0)])

    st = state()
    if path == "/__wake":
        if not user:
            return resp(401, {"detail": "Sign in first"}, "application/json")
        if st == "stopped":
            ec2.start_instances(InstanceIds=[c.instance_id])
            st = "pending"
        return resp(200, {"state": st}, "application/json")
    if path == "/healthz" or path.startswith(("/api/", "/media/")):
        return resp(503, {"detail": "The amilooking server is asleep. Reload the page to wake it.", "asleep": True, "state": st},
                    "application/json")
    if not user:
        return resp(200, PAGE.replace("__BODY__", SIGNIN.replace("__NEXT__", path if path.startswith("/") else "/")))
    return resp(200, PAGE.replace("__BODY__", WAKING))
