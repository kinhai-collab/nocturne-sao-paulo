#!/usr/bin/env python3
"""One-off ops script: recreate Enkai's internal TestFlight group "Enkai Kin"
with automatic distribution (hasAccessToAllBuilds) via the App Store Connect API.

Runs inside Codemagic using the team integration `mira-lab-apple`, which injects
APP_STORE_CONNECT_ISSUER_ID, APP_STORE_CONNECT_KEY_IDENTIFIER and
APP_STORE_CONNECT_PRIVATE_KEY. Credentials are resolved with codemagic-cli-tools argument types
(the same @env:/@file: and AuthKey_*.p8 lookup as the CLI), then signed with
AppStoreConnectApiClient. Key material is never printed.

Steps (idempotent; safe to re-run):
  1. Guard: app id/bundle id must be Enkai's. Snapshot old group testers and build state.
  2. Rename the old group to "Enkai Kin (old)".
  3. Create internal group "Enkai Kin" with hasAccessToAllBuilds=true.
  4. Add the old group's testers, plus Tanya/Cinthia when they are ASC users.
  5. Set usesNonExemptEncryption=false on build 1.0 (2) if compliance is pending.
  6. Verify build 1.0 (2) is available to internal testers through the new group.
  7. Delete the old group only if verification passed (DELETE_OLD_GROUP != "false").

DRY_RUN=true performs reads only and logs the writes it would make.
Any failure exits non-zero before the old group is deleted.
"""
import base64
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

APPLE_BASE = "https://api.appstoreconnect.apple.com"
APP_ID = "6843089976"
BUNDLE_ID = "com.kinhai.enkai.beta"
OLD_GROUP_ID = "5bb1f877-7c16-4959-a38c-8194300414fa"
GROUP_NAME = "Enkai Kin"
OLD_NAME = "Enkai Kin (old)"
TARGET_VERSION = "1.0"
TARGET_BUILD = "2"
EXTRA_EMAILS = ["tanya@miracopilot.com", "cinthia@miracopilot.com"]

DRY_RUN = os.environ.get("DRY_RUN", "false").strip().lower() == "true"
DELETE_OLD = os.environ.get("DELETE_OLD_GROUP", "true").strip().lower() != "false"
VERIFY_TIMEOUT = int(os.environ.get("VERIFY_TIMEOUT_SECONDS", "900"))
# Local mock testing only; ignored unless explicitly in test mode.
BASE = APPLE_BASE
if os.environ.get("ENKAI_ASC_TEST_MODE") == "1" and os.environ.get("ASC_BASE_URL"):
    BASE = os.environ["ASC_BASE_URL"].rstrip("/")

SUMMARY = {"dry_run": DRY_RUN, "steps": []}


def log(msg):
    print(msg, flush=True)


def step(name, **info):
    SUMMARY["steps"].append({"step": name, **info})
    log(f"[{name}] " + (json.dumps(info, sort_keys=True) if info else "ok"))


class AscError(Exception):
    def __init__(self, status, detail):
        super().__init__(f"HTTP {status}: {detail}")
        self.status = status
        self.detail = detail


def fail(msg):
    log(f"FAILED: {msg}")
    log("Stopping before deleting anything further; the old group is only deleted by the final delete_old step.")
    write_summary(ok=False, error=msg)
    sys.exit(1)


def write_summary(ok, error=None):
    SUMMARY["ok"] = ok
    if error:
        SUMMARY["error"] = error
    try:
        with open(os.environ.get("SUMMARY_PATH", "enkai-recreate-group-summary.json"), "w") as f:
            json.dump(SUMMARY, f, indent=2, sort_keys=True)
    except OSError:
        pass


# ---------------------------------------------------------------- auth
# Prefer the preinstalled codemagic-cli-tools client and its argument types
# (the same resolution path as `app-store-connect`). Fall back to PyJWT with a
# normalized key only after that resolution has been tried.
try:
    from codemagic.apple.app_store_connect import AppStoreConnectApiClient
    from codemagic.apple.app_store_connect import IssuerId
    from codemagic.apple.app_store_connect import KeyIdentifier
    HAS_CODEMAGIC_CLIENT = True
except ImportError:
    AppStoreConnectApiClient = IssuerId = KeyIdentifier = None
    HAS_CODEMAGIC_CLIENT = False

KNOWN_KEY_PREFIXES = ("@env:", "@file:")
CLI_KEY_LOCATIONS = (
    "./private_keys",
    "~/private_keys",
    "~/.private_keys",
    "~/.appstoreconnect/private_keys",
)

_client = None
_cached_token = {"value": None, "exp": 0}


def _env(name):
    value = os.environ.get(name)
    return value.strip() if value else ""


def _known_prefix(raw):
    s = (raw or "").lstrip()
    for prefix in KNOWN_KEY_PREFIXES:
        if s.startswith(prefix):
            return prefix
    return None


def _key_shape(label, raw):
    s = raw or ""
    stripped = s.strip()
    quoted = len(stripped) >= 2 and stripped[0] == stripped[-1] and stripped[0] in "'\""
    path_candidate = os.path.expanduser(stripped.strip("'\"").strip())
    info = {
        "label": label,
        "length": len(s),
        "has_begin": "BEGIN" in s,
        "literal_backslash_n": "\\n" in s,
        "line_count": len(s.splitlines()) if s else 0,
        "quoted": quoted,
        "looks_like_path": bool(path_candidate) and os.path.isfile(path_candidate),
    }
    prefix = _known_prefix(s)
    if prefix:
        info["prefix"] = prefix
    log("key_shape " + json.dumps(info, sort_keys=True))


def _log_env_names():
    names = sorted(k for k in os.environ if k.startswith("APP_STORE_CONNECT_"))
    log("env_names " + json.dumps(names))


def _pem_wrap(body):
    body = re.sub(r"\s+", "", body)
    lines = [body[i:i + 64] for i in range(0, len(body), 64)]
    return "-----BEGIN PRIVATE KEY-----\n" + "\n".join(lines) + "\n-----END PRIVATE KEY-----"


def _try_b64(text):
    compact = re.sub(r"\s+", "", text)
    if not compact or not re.fullmatch(r"[A-Za-z0-9+/_-]+=*", compact) or len(compact) < 64:
        return None
    pad = "=" * ((4 - len(compact) % 4) % 4)
    try:
        return base64.b64decode(compact + pad)
    except Exception:
        return None


def normalize_private_key(raw):
    """Turn common injected shapes into a PEM private key. Never logs key material."""
    if not raw or not str(raw).strip():
        raise ValueError("private key is empty")
    key = str(raw).strip()
    if len(key) >= 2 and key[0] == key[-1] and key[0] in "\"'":
        key = key[1:-1].strip()
    path_candidate = os.path.expanduser(key)
    if os.path.isfile(path_candidate):
        with open(path_candidate, "r", encoding="utf-8") as f:
            key = f.read().strip()
        if len(key) >= 2 and key[0] == key[-1] and key[0] in "\"'":
            key = key[1:-1].strip()
    key = key.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\\r", "\n")
    key = key.replace("\r\n", "\n").replace("\r", "\n").strip()
    if "BEGIN" in key:
        return key
    decoded = _try_b64(key)
    if decoded:
        try:
            as_text = decoded.decode("ascii")
        except UnicodeDecodeError:
            as_text = None
        if as_text and "BEGIN" in as_text:
            return as_text.replace("\r\n", "\n").strip()
        if decoded.startswith(b"\x30"):
            return _pem_wrap(base64.b64encode(decoded).decode("ascii"))
    return _pem_wrap(key)


def _validate_pem(pem):
    try:
        from cryptography.hazmat.primitives.serialization import load_pem_private_key
        load_pem_private_key(pem.encode(), None)
    except Exception as e:
        raise ValueError(f"normalized private key is not a valid PEM ({type(e).__name__})") from None


def _introspect_codemagic():
    if not HAS_CODEMAGIC_CLIENT:
        log("codemagic_package: missing (not importable in this interpreter)")
        return
    try:
        import codemagic
        log("codemagic_package " + json.dumps({
            "version": getattr(codemagic, "__version__", "unknown"),
            "file": getattr(codemagic, "__file__", None),
        }, sort_keys=True))
    except Exception as e:
        log(f"codemagic_package: introspect failed ({type(e).__name__})")


def _discover_cli_arg_class(env_key):
    """Return (class, qualified_name) for the CLI argument type bound to env_key."""
    tried = []
    try:
        from codemagic.tools.app_store_connect.arguments import Types
        for name in dir(Types):
            obj = getattr(Types, name)
            if getattr(obj, "environment_variable_key", None) == env_key:
                return obj, f"codemagic.tools.app_store_connect.arguments.Types.{name}"
        tried.append("Types.* (no match)")
    except Exception as e:
        tried.append(f"Types: {type(e).__name__}")
    # Walk the installed package for a class with this environment_variable_key
    # and from_environment_variable_default (version-safe).
    try:
        import codemagic
        import pkgutil
        import inspect
        import importlib
        for modinfo in pkgutil.walk_packages(codemagic.__path__, "codemagic."):
            name = modinfo.name
            if "test" in name or "google" in name or "firebase" in name or "android" in name:
                continue
            if "app_store_connect" not in name and "argument" not in name:
                continue
            try:
                mod = importlib.import_module(name)
            except Exception:
                continue
            for cls_name, obj in inspect.getmembers(mod, inspect.isclass):
                if getattr(obj, "environment_variable_key", None) == env_key and hasattr(
                    obj, "from_environment_variable_default"
                ):
                    return obj, f"{obj.__module__}.{obj.__qualname__}"
    except Exception as e:
        tried.append(f"walk: {type(e).__name__}")
    log("cli_type_lookup_failed " + json.dumps({"env_key": env_key, "tried": tried}))
    return None, None


def _resolve_via_cli_type(env_key):
    cls, qname = _discover_cli_arg_class(env_key)
    if cls is None:
        return None, "no_cli_type"
    log(f"cli_type {env_key} -> {qname}")
    try:
        inst = cls.from_environment_variable_default()
    except Exception as e:
        # Do not include the exception message; it may echo the raw value.
        log(f"cli_type {env_key} from_environment_variable_default raised {type(e).__name__}")
        return None, f"{qname} raised {type(e).__name__}"
    if inst is None:
        return None, f"{qname}.from_environment_variable_default() returned None"
    value = inst.value if hasattr(inst, "value") else inst
    return value, qname


def _authkey_paths(key_id):
    locations = list(CLI_KEY_LOCATIONS)
    try:
        from codemagic.tools.app_store_connect.arguments import Types
        locations = [str(p) for p in Types.PrivateKeyArgument.PRIVATE_KEY_LOCATIONS]
    except Exception:
        pass
    name = f"AuthKey_{key_id}.p8"
    out = []
    for loc in locations:
        out.append(os.path.join(os.path.expanduser(loc), name))
    return out


def _resolve_from_authkey_file(key_id):
    if not key_id:
        return None
    for path in _authkey_paths(key_id):
        if os.path.isfile(path):
            log(f"authkey_file_found: yes (path omitted)")
            with open(path, "r", encoding="utf-8") as f:
                return f.read()
    log("authkey_file_found: no")
    return None


def _as_issuer(value):
    text = str(value).strip()
    return IssuerId(text) if HAS_CODEMAGIC_CLIENT else text


def _as_key_id(value):
    text = str(value).strip()
    return KeyIdentifier(text) if HAS_CODEMAGIC_CLIENT else text


def _load_credentials():
    _log_env_names()
    _introspect_codemagic()
    raw = _env("APP_STORE_CONNECT_PRIVATE_KEY") or _env("APP_STORE_CONNECT_PRIVATE_KEY_PATH")
    if raw:
        _key_shape("raw", raw)
    elif "APP_STORE_CONNECT_PRIVATE_KEY" not in os.environ and "APP_STORE_CONNECT_PRIVATE_KEY_PATH" not in os.environ:
        log("key_shape omitted: no APP_STORE_CONNECT_PRIVATE_KEY or _PATH in the environment")

    issuer_val, issuer_src = _resolve_via_cli_type("APP_STORE_CONNECT_ISSUER_ID")
    key_id_val, key_id_src = _resolve_via_cli_type("APP_STORE_CONNECT_KEY_IDENTIFIER")
    if issuer_val is None:
        issuer_val = _env("APP_STORE_CONNECT_ISSUER_ID") or None
        issuer_src = "env_plaintext" if issuer_val else "missing"
    if key_id_val is None:
        key_id_val = _env("APP_STORE_CONNECT_KEY_IDENTIFIER") or None
        key_id_src = "env_plaintext" if key_id_val else "missing"
    if not issuer_val:
        fail("APP_STORE_CONNECT_ISSUER_ID is not set; the workflow must use integrations.app_store_connect")
    if not key_id_val:
        fail("APP_STORE_CONNECT_KEY_IDENTIFIER is not set; the workflow must use integrations.app_store_connect")
    log("credential_sources " + json.dumps({"issuer": issuer_src, "key_id": key_id_src}))

    pem = None
    pem_src = None
    key_val, key_src = _resolve_via_cli_type("APP_STORE_CONNECT_PRIVATE_KEY")
    if key_val:
        try:
            pem = normalize_private_key(str(key_val))
            _validate_pem(pem)
            pem_src = f"cli_type:{key_src}"
        except ValueError:
            log("cli_type private key did not become a valid PEM; trying other sources")
            pem = None
    if pem is None:
        file_raw = _resolve_from_authkey_file(str(key_id_val))
        if file_raw:
            try:
                pem = normalize_private_key(file_raw)
                _validate_pem(pem)
                pem_src = "authkey_file"
            except ValueError:
                pem = None
    if pem is None and raw:
        try:
            pem = normalize_private_key(raw)
            _validate_pem(pem)
            pem_src = "normalized_env"
        except ValueError as e:
            fail(
                "could not load the App Store Connect private key via CLI argument types, "
                f"AuthKey file locations, or local normalization ({e})"
            )
    if pem is None:
        fail("APP_STORE_CONNECT_PRIVATE_KEY is not set and no AuthKey file was found")
    _key_shape("normalized", pem)
    log(f"private_key_source: {pem_src}")
    return _as_issuer(issuer_val), _as_key_id(key_id_val), pem


def _make_token_with_client(issuer, key_id, pem):
    client = AppStoreConnectApiClient(
        key_id,
        issuer,
        pem,
        enable_jwt_cache=False,
    )
    return client, client.jwt


def _make_token_with_pyjwt(issuer, key_id, pem):
    import jwt
    exp = int(time.time()) + 15 * 60
    value = jwt.encode(
        {"iss": str(issuer), "iat": int(time.time()), "exp": exp, "aud": "appstoreconnect-v1"},
        pem,
        algorithm="ES256",
        headers={"kid": str(key_id), "typ": "JWT"},
    )
    if isinstance(value, bytes):
        value = value.decode()
    return value, exp


def token():
    now = int(time.time())
    if _cached_token["value"] and _cached_token["exp"] - now > 90:
        return _cached_token["value"]
    issuer, key_id, pem = _load_credentials()
    global _client
    if HAS_CODEMAGIC_CLIENT:
        _client, value = _make_token_with_client(issuer, key_id, pem)
        _cached_token.update(value=value, exp=now + 15 * 60)
        log("auth: AppStoreConnectApiClient")
        return value
    value, exp = _make_token_with_pyjwt(issuer, key_id, pem)
    _cached_token.update(value=value, exp=exp)
    log("auth: pyjwt fallback")
    return value


# ---------------------------------------------------------------- http
def call(method, path_or_url, body=None, query=None, ok=(200, 201, 204)):
    url = path_or_url if path_or_url.startswith("http") else BASE + path_or_url
    if query:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(query, safe="[],.")
    data = None if body is None else json.dumps(body).encode()
    attempts = 4 if method == "GET" else 2
    for attempt in range(1, attempts + 1):
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", "Bearer " + token())
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw = resp.read()
                status = resp.status
        except urllib.error.HTTPError as e:
            raw = e.read()
            status = e.code
        except urllib.error.URLError as e:
            if attempt < attempts:
                time.sleep(2 * attempt)
                continue
            raise AscError(0, f"network error: {e.reason}")
        if status in ok:
            return json.loads(raw) if raw else {}
        retryable = status == 429 or (method == "GET" and status >= 500)
        if retryable and attempt < attempts:
            time.sleep(3 * attempt)
            continue
        # Surface only Apple's error title/detail, never headers or tokens.
        detail = ""
        try:
            errs = json.loads(raw).get("errors", [])
            detail = "; ".join(f"{x.get('title', '')}: {x.get('detail', '')}" for x in errs)
        except Exception:
            detail = "(unparseable error body)"
        raise AscError(status, detail)


def paged(path, query=None):
    out, included = [], []
    page = call("GET", path, query=query)
    while True:
        out += page.get("data", [])
        included += page.get("included", [])
        nxt = page.get("links", {}).get("next")
        if not nxt:
            return out, included
        page = call("GET", nxt)


def write(desc, method, path, body=None, ok=(200, 201, 204)):
    if DRY_RUN:
        log(f"DRY_RUN would {desc}")
        return None
    log(f"doing: {desc}")
    return call(method, path, body=body, ok=ok)


# ---------------------------------------------------------------- helpers
def list_groups():
    data, _ = paged(
        f"/v1/apps/{APP_ID}/betaGroups",
        {"limit": 200, "fields[betaGroups]": "name,isInternalGroup,hasAccessToAllBuilds"},
    )
    return data


def group_testers(group_id):
    data, _ = paged(
        f"/v1/betaGroups/{group_id}/betaTesters",
        {"limit": 200, "fields[betaTesters]": "email,firstName,lastName,state,inviteType"},
    )
    return data


def find_target_build():
    data, included = paged(
        "/v1/builds",
        {
            "filter[app]": APP_ID,
            "include": "preReleaseVersion",
            "fields[builds]": "version,processingState,usesNonExemptEncryption,expired,uploadedDate",
            "fields[preReleaseVersions]": "version",
            "sort": "-uploadedDate",
            "limit": 50,
        },
    )
    versions = {i["id"]: i["attributes"].get("version") for i in included if i["type"] == "preReleaseVersions"}
    for b in data:
        rel = (b.get("relationships", {}).get("preReleaseVersion", {}) or {}).get("data") or {}
        if b["attributes"].get("version") == TARGET_BUILD and versions.get(rel.get("id")) == TARGET_VERSION:
            return b
    return None


def describe_build(b):
    if not b:
        return None
    a = b["attributes"]
    return {
        "id": b["id"],
        "version": f"{TARGET_VERSION} ({a.get('version')})",
        "processingState": a.get("processingState"),
        "usesNonExemptEncryption": a.get("usesNonExemptEncryption"),
        "expired": a.get("expired"),
        "uploadedDate": a.get("uploadedDate"),
    }


def build_beta_detail(build_id):
    d = call("GET", f"/v1/builds/{build_id}/buildBetaDetail").get("data", {})
    return d.get("attributes", {})


def asc_user(email):
    """Returns (status, info): 'user', 'not_user' or 'unknown' (cannot query users)."""
    try:
        data, _ = paged("/v1/users", {"filter[username]": email, "limit": 5})
    except AscError as e:
        if e.status in (401, 403):
            return "unknown", {"reason": f"users API not permitted ({e.status})"}
        raise
    if not data:
        return "not_user", {}
    a = data[0]["attributes"]
    return "user", {"firstName": a.get("firstName"), "lastName": a.get("lastName")}


# ---------------------------------------------------------------- main
def main():
    log(f"Enkai Kin group recreation  DRY_RUN={DRY_RUN}  DELETE_OLD_GROUP={DELETE_OLD}")

    # 1. guards and snapshot
    app = call("GET", f"/v1/apps/{APP_ID}").get("data", {})
    bundle = app.get("attributes", {}).get("bundleId")
    if bundle != BUNDLE_ID:
        fail(f"app {APP_ID} has bundle id {bundle!r}, expected {BUNDLE_ID!r}; refusing to continue")
    step("guard", app=APP_ID, bundle=bundle)

    groups = list_groups()
    by_id = {g["id"]: g for g in groups}
    step("groups", groups=[{"id": g["id"], "name": g["attributes"]["name"],
                            "internal": g["attributes"].get("isInternalGroup"),
                            "allBuilds": g["attributes"].get("hasAccessToAllBuilds")} for g in groups])

    old = by_id.get(OLD_GROUP_ID)
    new_candidates = [g for g in groups if g["attributes"]["name"] == GROUP_NAME and g["id"] != OLD_GROUP_ID]
    if len(new_candidates) > 1:
        fail(f"{len(new_candidates)} groups named {GROUP_NAME!r} besides the old one; resolve manually")
    new = new_candidates[0] if new_candidates else None
    if new and not (new["attributes"].get("isInternalGroup") and new["attributes"].get("hasAccessToAllBuilds")):
        fail(f"existing group {new['id']} named {GROUP_NAME!r} is not internal with automatic distribution; resolve manually")
    if old:
        if not old["attributes"].get("isInternalGroup"):
            fail("old group is not an internal group; refusing to continue")
        if old["attributes"]["name"] not in (GROUP_NAME, OLD_NAME):
            fail(f"old group is named {old['attributes']['name']!r}, expected {GROUP_NAME!r} or {OLD_NAME!r}")
    if not old and not new:
        fail("neither the old group nor a new automatic-distribution group exists; nothing to recreate from")

    source_group = old["id"] if old else new["id"]
    testers = group_testers(source_group)
    expected = {}
    for t in testers:
        a = t["attributes"]
        expected[(a.get("email") or "").lower()] = {"id": t["id"], "firstName": a.get("firstName"),
                                                   "lastName": a.get("lastName"), "state": a.get("state")}
    step("tester_snapshot", source="old" if old else "new", count=len(expected),
         testers=[{"email": e, "state": v["state"]} for e, v in sorted(expected.items())])

    build = find_target_build()
    step("build_snapshot", build=describe_build(build))
    if not build:
        fail(f"build {TARGET_VERSION} ({TARGET_BUILD}) not found for app {APP_ID}")
    if build["attributes"].get("expired"):
        fail("build is expired")

    # 2. rename old group
    if old and old["attributes"]["name"] != OLD_NAME:
        write(f"rename group {OLD_GROUP_ID} to {OLD_NAME!r}", "PATCH", f"/v1/betaGroups/{OLD_GROUP_ID}",
              {"data": {"type": "betaGroups", "id": OLD_GROUP_ID, "attributes": {"name": OLD_NAME}}})
        step("rename_old", renamed=True)
    else:
        step("rename_old", renamed=False, reason="already renamed or absent")

    # 3. create the new group
    new_id = new["id"] if new else None
    if not new:
        resp = write(f"create internal group {GROUP_NAME!r} with hasAccessToAllBuilds=true", "POST", "/v1/betaGroups", {
            "data": {"type": "betaGroups",
                     "attributes": {"name": GROUP_NAME, "isInternalGroup": True, "hasAccessToAllBuilds": True},
                     "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}})
        if resp:
            new_id = resp["data"]["id"]
            a = resp["data"]["attributes"]
            if not (a.get("isInternalGroup") and a.get("hasAccessToAllBuilds")):
                fail(f"created group {new_id} did not come back internal with automatic distribution")
        step("create_new", id=new_id or "(dry run)", created=True)
    else:
        step("create_new", id=new_id, created=False, reason="already exists")

    # 4. testers
    current = {}
    if new_id:
        for t in group_testers(new_id):
            current[(t["attributes"].get("email") or "").lower()] = t["id"]
    added = []
    for email, info in sorted(expected.items()):
        if email in current:
            continue
        write(f"add tester {email} to the new group", "POST", f"/v1/betaGroups/{new_id or '<new>'}/relationships/betaTesters",
              {"data": [{"type": "betaTesters", "id": info["id"]}]})
        added.append(email)
    step("copy_testers", added=added, already_present=sorted(set(expected) & set(current)))

    extras = {"added": [], "skipped": []}
    for email in EXTRA_EMAILS:
        if email in expected or email in current:
            extras["skipped"].append({"email": email, "reason": "already in group"})
            continue
        status, info = asc_user(email)
        if status == "not_user":
            extras["skipped"].append({"email": email, "reason": "not an App Store Connect user yet"})
            continue
        existing, _ = paged("/v1/betaTesters", {"filter[email]": email, "limit": 5})
        try:
            if existing:
                write(f"add existing tester {email}", "POST",
                      f"/v1/betaGroups/{new_id or '<new>'}/relationships/betaTesters",
                      {"data": [{"type": "betaTesters", "id": existing[0]["id"]}]})
            else:
                attrs = {"email": email}
                if info.get("firstName"):
                    attrs["firstName"] = info["firstName"]
                if info.get("lastName"):
                    attrs["lastName"] = info["lastName"]
                write(f"create tester {email} in the new group", "POST", "/v1/betaTesters", {
                    "data": {"type": "betaTesters", "attributes": attrs,
                             "relationships": {"betaGroups": {"data": [{"type": "betaGroups", "id": new_id or "<new>"}]}}}})
            extras["added"].append(email)
        except AscError as e:
            # Extras are best effort: Apple rejects people who are not team members.
            extras["skipped"].append({"email": email, "reason": f"Apple refused: {e.detail or e.status}"})
    step("extra_testers", **extras)

    # 5. export compliance
    if build["attributes"].get("usesNonExemptEncryption") is None:
        if build["attributes"].get("processingState") != "VALID":
            step("export_compliance", changed=False, reason="build not processed yet")
        else:
            write("set usesNonExemptEncryption=false on build 1.0 (2)", "PATCH", f"/v1/builds/{build['id']}",
                  {"data": {"type": "builds", "id": build["id"], "attributes": {"usesNonExemptEncryption": False}}})
            step("export_compliance", changed=True)
    else:
        step("export_compliance", changed=False, reason="already answered",
             value=build["attributes"]["usesNonExemptEncryption"])

    if DRY_RUN:
        step("verify", skipped=True, reason="dry run")
        step("delete_old", skipped=True, reason="dry run")
        write_summary(ok=True)
        log("DRY_RUN complete. No changes were made.")
        return

    # 6. verify
    deadline = time.time() + VERIFY_TIMEOUT
    attached_tried = False
    last = None
    while True:
        b = find_target_build()
        group_now = call("GET", f"/v1/betaGroups/{new_id}").get("data", {}).get("attributes", {})
        members = {(t["attributes"].get("email") or "").lower() for t in group_testers(new_id)}
        detail = build_beta_detail(b["id"]) if b else {}
        problems = []
        if not b:
            problems.append("build not found")
        else:
            if b["attributes"].get("processingState") != "VALID":
                problems.append(f"processingState={b['attributes'].get('processingState')}")
            if b["attributes"].get("usesNonExemptEncryption") is None:
                problems.append("export compliance unanswered")
            if b["attributes"].get("expired"):
                problems.append("build expired")
            if detail.get("internalBuildState") != "IN_BETA_TESTING":
                problems.append(f"internalBuildState={detail.get('internalBuildState')}")
        if not (group_now.get("isInternalGroup") and group_now.get("hasAccessToAllBuilds")):
            problems.append("new group is not internal with automatic distribution")
        missing = sorted(set(expected) - members)
        if missing:
            problems.append(f"testers missing from new group: {missing}")
        if problems != last:
            log(f"verify: {problems or 'all checks passed'}")
            last = problems
        if not problems:
            break
        if time.time() > deadline:
            fail("verification did not pass in time: " + "; ".join(problems))
        # One explicit attach attempt in case an existing build is not picked up automatically.
        if not attached_tried and b and detail.get("internalBuildState") != "IN_BETA_TESTING":
            attached_tried = True
            try:
                call("POST", f"/v1/betaGroups/{new_id}/relationships/builds",
                     {"data": [{"type": "builds", "id": b["id"]}]})
                log("explicit build attach accepted")
            except AscError as e:
                log(f"explicit build attach not accepted: {e.status} {e.detail}")
        time.sleep(30)

    try:
        group_builds, _ = paged(f"/v1/betaGroups/{new_id}/builds", {"limit": 50})
        listed = any(x["id"] == b["id"] for x in group_builds)
    except AscError:
        listed = None
    step("verify", passed=True, build=describe_build(find_target_build()),
         internalBuildState=detail.get("internalBuildState"), build_listed_in_group=listed,
         new_group_id=new_id, members=sorted(members))

    # 7. delete old group
    if not old:
        step("delete_old", deleted=False, reason="old group already gone")
    elif not DELETE_OLD:
        step("delete_old", deleted=False, reason="DELETE_OLD_GROUP=false")
    else:
        write(f"delete old group {OLD_GROUP_ID}", "DELETE", f"/v1/betaGroups/{OLD_GROUP_ID}")
        step("delete_old", deleted=True)

    write_summary(ok=True)
    log(f"DONE. New group id: {new_id}")


if __name__ == "__main__":
    try:
        main()
    except AscError as e:
        fail(f"App Store Connect API error ({e})")
