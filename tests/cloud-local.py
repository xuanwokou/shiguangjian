"""Smoke test only the isolated Wrangler dev instance (never the deployed database)."""
import json
import time
from http.client import HTTPConnection

base = "http://127.0.0.1:8796"
session = ""


def call(path, method="GET", body=None, expected=200, origin=base):
    client = HTTPConnection("127.0.0.1", 8796, timeout=12)
    headers = {"Origin": origin, "Cookie": session}
    if isinstance(body, dict):
        body = json.dumps(body)
        headers["Content-Type"] = "application/json"
    if isinstance(body, bytes):
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    client.request(method, path, body, headers)
    response = client.getresponse()
    raw = response.read()
    client.close()
    assert response.status == expected, (path, response.status, raw[:200])
    print(method, path, expected)
    if response.getheader("Set-Cookie"):
        return response.getheader("Set-Cookie").split(";")[0]
    return json.loads(raw) if "application/json" in response.getheader("Content-Type", "") else raw


assert b"/unlock" in call("/")
call("/api/state",expected=401)
call("/unlock","POST",b"code=bad",401)
session = call("/unlock","POST",b"code=local-testing-only",303)
assert b"app.js" in call("/")
assert call("/api/state")["mail"]["cloud"]
call("/api/settings","PUT",{"email":"name@example.org"})
call("/api/settings","PUT",{"email":"","smtp":{"host":""}},400)
assert call("/api/state")["email"] == "name@example.org"
call("/api/events","POST",{},403,origin="https://other.example")
event = {"title":"云端自测","start":"2024-02-29T16:30","email":""}
new = call("/api/events","POST",event)["events"][-1]
url = f"/api/events/{new['id']}"
updated = call(url,"PUT",dict(event,title="更新日程",revision=new["revision"]))["events"][-1]
assert updated["title"] == "更新日程"
call(url,"DELETE",{"revision":new["revision"]},409)
call(url,"DELETE",{"revision":updated["revision"]})
call("/api/settings","PUT",{"email":""})
before = call("/api/state")["mail"]["checkedAt"]
for _ in range(12):
    time.sleep(1)
    if call("/api/state")["mail"]["checkedAt"] > before:
        break
else:
    raise AssertionError("Durable Object alarm did not run")
session = call("/logout","POST",b"logout=yes",303)
call("/api/state",expected=401)
