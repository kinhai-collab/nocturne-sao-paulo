#!/usr/bin/env python3
"""Read-mostly ops script: list TestFlight builds for Enkai and apply two
approved fixes if needed (export compliance = no non-exempt encryption, and
one explicit add of build number 2 to the existing Enkai Kin group).

Does not recreate or rename groups. Key material is never printed.
"""
import importlib.util
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location(
    "enkai_ops_asc", HERE / "ops-recreate-enkai-kin-group.py"
)
ops = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ops)

APP_ID = "6843089976"
BUNDLE_ID = "com.kinhai.enkai.beta"
GROUP_ID = "5bb1f877-7c16-4959-a38c-8194300414fa"
TARGET_BUILD_NUMBER = "2"
EXPECTED_COMMIT = "db66053"
EXPECTED_MARKETING = "1.0"
SUMMARY_PATH = os.environ.get("SUMMARY_PATH", "enkai-testflight-status-summary.json")
SUMMARY = {"writes": [], "builds": [], "notes": []}


def log(msg):
    print(msg, flush=True)


def step(name, **info):
    SUMMARY.setdefault("steps", []).append({"step": name, **info})
    log(f"[{name}] " + (json.dumps(info, sort_keys=True, default=str) if info else "ok"))


def write_summary(ok, error=None):
    SUMMARY["ok"] = ok
    if error:
        SUMMARY["error"] = error
    try:
        with open(SUMMARY_PATH, "w", encoding="utf-8") as f:
            json.dump(SUMMARY, f, indent=2, sort_keys=True, default=str)
    except OSError:
        pass


def fail(msg):
    log(f"FAILED: {msg}")
    write_summary(ok=False, error=msg)
    sys.exit(1)


def rel_id(resource, name):
    data = (resource.get("relationships", {}).get(name, {}) or {}).get("data")
    if isinstance(data, list):
        return [d.get("id") for d in data if d]
    if isinstance(data, dict):
        return data.get("id")
    return None


def included_map(included):
    out = {}
    for item in included or []:
        out[(item.get("type"), item.get("id"))] = item
    return out


def try_paged(path, query=None):
    try:
        data, included = ops.paged(path, query=query)
        return data, included, None
    except ops.AscError as e:
        return [], [], f"HTTP {e.status}: {e.detail}"


def list_builds():
    # No sparse fieldset: the earlier lookup omitted preReleaseVersion from
    # fields[builds], which can drop the relationship needed to match "1.0".
    data, included, err = try_paged(
        "/v1/builds",
        {
            "filter[app]": APP_ID,
            "include": "preReleaseVersion,buildBetaDetail,betaGroups,buildUpload",
            "sort": "-uploadedDate",
            "limit": 200,
            "limit[betaGroups]": 50,
        },
    )
    if err and "include" in err.lower():
        log(f"full include was rejected ({err}); retrying with preReleaseVersion,buildBetaDetail")
        data, included, err = try_paged(
            "/v1/builds",
            {
                "filter[app]": APP_ID,
                "include": "preReleaseVersion,buildBetaDetail,betaGroups",
                "sort": "-uploadedDate",
                "limit": 200,
            },
        )
    if err:
        fail(f"listing builds failed: {err}")
    return data, included


def build_beta_detail(build, included):
    bid = rel_id(build, "buildBetaDetail")
    item = included.get(("buildBetaDetails", bid)) if bid else None
    if item:
        return item.get("attributes", {}) or {}
    try:
        d = ops.call("GET", f"/v1/builds/{build['id']}/buildBetaDetail").get("data") or {}
        return d.get("attributes", {}) or {}
    except ops.AscError as e:
        return {"error": f"HTTP {e.status}: {e.detail}"}


def describe(build, included, group_build_ids):
    a = build.get("attributes", {}) or {}
    pre_id = rel_id(build, "preReleaseVersion")
    pre = included.get(("preReleaseVersions", pre_id), {}) if pre_id else {}
    marketing = (pre.get("attributes") or {}).get("version")
    groups = rel_id(build, "betaGroups") or []
    if not isinstance(groups, list):
        groups = [groups] if groups else []
    in_group = (build["id"] in group_build_ids) or (GROUP_ID in groups)
    detail = build_beta_detail(build, included)
    upload_id = rel_id(build, "buildUpload")
    upload = included.get(("buildUploads", upload_id), {}) if upload_id else {}
    return {
        "id": build["id"],
        "marketingVersion": marketing,
        "buildNumber": a.get("version"),
        "uploadedDate": a.get("uploadedDate"),
        "processingState": a.get("processingState"),
        "expired": a.get("expired"),
        "usesNonExemptEncryption": a.get("usesNonExemptEncryption"),
        "buildAudienceType": a.get("buildAudienceType"),
        "internalBuildState": detail.get("internalBuildState"),
        "externalBuildState": detail.get("externalBuildState"),
        "linkedToEnkaiKin": in_group,
        "betaGroupIds": groups,
        "preReleaseVersionId": pre_id,
        "buildUploadId": upload_id,
        "buildUpload": (upload.get("attributes") or None),
    }


def simulate_old_lookup(builds, included):
    """Replay the recreate script's finder and explain a null result."""
    # Exact query the recreate script used.
    data, inc, err = try_paged(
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
    versions = {i["id"]: i["attributes"].get("version") for i in inc if i.get("type") == "preReleaseVersions"}
    notes = []
    matches = []
    if err:
        notes.append(f"old query failed: {err}")
        data = builds
        versions = {
            i["id"]: (i.get("attributes") or {}).get("version")
            for i in included.values()
            if i.get("type") == "preReleaseVersions"
        } if isinstance(included, dict) else {}
    for b in data:
        rel = rel_id(b, "preReleaseVersion")
        build_no = (b.get("attributes") or {}).get("version")
        marketing = versions.get(rel)
        reason = []
        if build_no != "2":
            reason.append(
                f"build number {build_no!r} (type {type(build_no).__name__}) "
                f"{'would match if stringified' if str(build_no) == '2' else 'is not 2'}"
            )
        if rel is None:
            reason.append(
                "preReleaseVersion relationship missing (likely because fields[builds] "
                "omitted preReleaseVersion in the sparse fieldset)"
            )
        elif marketing is None:
            reason.append(f"preReleaseVersion {rel} was not in included")
        elif marketing != "1.0":
            reason.append(f"marketing version {marketing!r} != '1.0' (e.g. '1.0.0' vs '1.0')")
        row = {"id": b["id"], "buildNumber": build_no, "marketingVersion": marketing, "rejected_because": reason or None}
        if not reason:
            matches.append(row)
        notes.append(row)
    return {
        "old_query_error": err,
        "old_query_build_count": len(data),
        "old_query_included_prerelease_count": len(versions),
        "would_have_matched": matches,
        "per_build": notes,
        "explanation": (
            "The recreate script required attributes.version == '2' (strict, no str()) "
            "AND included preReleaseVersion.version == '1.0'. A marketing version such as "
            "'1.0.0', a numeric build number, a missing relationship from the sparse "
            "fieldset, or the build simply not being in App Store Connect would all "
            "return null."
        ),
    }


def same_build_number(value):
    return str(value).lstrip("0") == TARGET_BUILD_NUMBER or str(value) == TARGET_BUILD_NUMBER


def pick_build_2(summaries):
    candidates = [s for s in summaries if same_build_number(s.get("buildNumber"))]
    # Already newest-first from the listing.
    return candidates, (candidates[0] if candidates else None)


def list_group_builds():
    data, included, err = try_paged(f"/v1/betaGroups/{GROUP_ID}/builds", {"limit": 200, "include": "preReleaseVersion"})
    return data, included, err


def list_prerelease_versions():
    data, included, err = try_paged(
        f"/v1/apps/{APP_ID}/preReleaseVersions",
        {"include": "builds", "limit": 200, "limit[builds]": 50},
    )
    rows = []
    for v in data:
        build_ids = rel_id(v, "builds") or []
        if not isinstance(build_ids, list):
            build_ids = [build_ids] if build_ids else []
        rows.append({
            "id": v["id"],
            "version": (v.get("attributes") or {}).get("version"),
            "platform": (v.get("attributes") or {}).get("platform"),
            "buildIds": build_ids,
            "buildCount": len(build_ids),
        })
    return rows, err


def list_build_uploads():
    attempts = [
        (f"/v1/apps/{APP_ID}/buildUploads", {"limit": 200, "sort": "-uploadedDate"}),
        ("/v1/buildUploads", {"filter[app]": APP_ID, "limit": 200}),
    ]
    last_err = None
    for path, query in attempts:
        data, included, err = try_paged(path, query)
        if not err:
            rows = []
            for u in data:
                a = u.get("attributes") or {}
                state = a.get("state")
                if isinstance(state, dict):
                    state_name = state.get("state")
                else:
                    state_name = state
                rows.append({
                    "id": u["id"],
                    "cfBundleShortVersionString": a.get("cfBundleShortVersionString"),
                    "cfBundleVersion": a.get("cfBundleVersion"),
                    "platform": a.get("platform"),
                    "state": state_name,
                    "rawState": state,
                })
            return rows, None, path
        last_err = f"{path}: {err}"
    return [], last_err, None


def do_write(desc, method, path, body=None):
    log(f"WRITE {method} {path}  {desc}")
    SUMMARY["writes"].append({"method": method, "path": path, "desc": desc})
    try:
        resp = ops.call(method, path, body=body)
        log(f"WRITE ok: {desc}")
        SUMMARY["writes"][-1]["ok"] = True
        return resp
    except ops.AscError as e:
        log(f"WRITE failed: {desc}  HTTP {e.status}: {e.detail}")
        SUMMARY["writes"][-1]["ok"] = False
        SUMMARY["writes"][-1]["error"] = f"HTTP {e.status}: {e.detail}"
        return None


def apply_approved_fixes(target, group_build_ids):
    if not target:
        log("No build number 2 found; no writes.")
        return
    # Refresh the build so we act on current attributes.
    try:
        fresh = ops.call(
            "GET",
            f"/v1/builds/{target['id']}",
            query={"include": "buildBetaDetail,betaGroups,preReleaseVersion"},
        )
    except ops.AscError as e:
        log(f"Could not refresh build {target['id']}: HTTP {e.status}: {e.detail}")
        return
    build = fresh.get("data") or {}
    inc = included_map(fresh.get("included") or [])
    a = build.get("attributes") or {}
    detail = build_beta_detail(build, inc)
    groups = rel_id(build, "betaGroups") or []
    if not isinstance(groups, list):
        groups = [groups] if groups else []
    linked = (build["id"] in group_build_ids) or (GROUP_ID in groups)
    log(
        "target_build_current "
        + json.dumps({
            "id": build["id"],
            "buildNumber": a.get("version"),
            "processingState": a.get("processingState"),
            "usesNonExemptEncryption": a.get("usesNonExemptEncryption"),
            "internalBuildState": detail.get("internalBuildState"),
            "linkedToEnkaiKin": linked,
        }, sort_keys=True)
    )

    if a.get("processingState") == "VALID" and a.get("usesNonExemptEncryption") is None:
        do_write(
            "set usesNonExemptEncryption=false on build number 2 (Kin approved: no non-exempt encryption)",
            "PATCH",
            f"/v1/builds/{build['id']}",
            {"data": {"type": "builds", "id": build["id"], "attributes": {"usesNonExemptEncryption": False}}},
        )
        # Re-read detail after compliance, which often unblocks IN_BETA_TESTING.
        try:
            fresh = ops.call(
                "GET",
                f"/v1/builds/{build['id']}",
                query={"include": "buildBetaDetail,betaGroups"},
            )
            build = fresh.get("data") or build
            inc = included_map(fresh.get("included") or [])
            a = build.get("attributes") or a
            detail = build_beta_detail(build, inc)
        except ops.AscError:
            pass
    elif a.get("usesNonExemptEncryption") is not None:
        log(f"export compliance already set: usesNonExemptEncryption={a.get('usesNonExemptEncryption')}")
    else:
        log(f"skip export compliance write: processingState={a.get('processingState')}")

    if detail.get("internalBuildState") != "IN_BETA_TESTING" and not linked:
        do_write(
            f"explicitly add build number 2 to Enkai Kin group {GROUP_ID}",
            "POST",
            f"/v1/betaGroups/{GROUP_ID}/relationships/builds",
            {"data": [{"type": "builds", "id": build["id"]}]},
        )
    elif linked:
        log("build is already linked to Enkai Kin; no group add")
    else:
        log(f"no group add: internalBuildState={detail.get('internalBuildState')}")


def main():
    log(f"Enkai TestFlight build status  app={APP_ID}  expected commit {EXPECTED_COMMIT} build {TARGET_BUILD_NUMBER}")
    app = ops.call("GET", f"/v1/apps/{APP_ID}").get("data", {})
    bundle = (app.get("attributes") or {}).get("bundleId")
    if bundle != BUNDLE_ID:
        fail(f"app {APP_ID} has bundle id {bundle!r}, expected {BUNDLE_ID!r}")
    step("guard", app=APP_ID, bundle=bundle)

    group = None
    try:
        group = ops.call("GET", f"/v1/betaGroups/{GROUP_ID}").get("data") or {}
        ga = group.get("attributes") or {}
        step("group", id=GROUP_ID, groupName=ga.get("name"), internal=ga.get("isInternalGroup"),
             allBuilds=ga.get("hasAccessToAllBuilds"))
        if ga.get("hasAccessToAllBuilds"):
            log("NOTE: Enkai Kin already has hasAccessToAllBuilds=true; group recreation is not needed.")
    except ops.AscError as e:
        step("group", error=f"HTTP {e.status}: {e.detail}")

    group_builds, group_inc, group_err = list_group_builds()
    group_ids = {b["id"] for b in group_builds}
    group_rows = []
    ginc = included_map(group_inc)
    for b in group_builds:
        pre_id = rel_id(b, "preReleaseVersion")
        pre = ginc.get(("preReleaseVersions", pre_id), {}) if pre_id else {}
        group_rows.append({
            "id": b["id"],
            "marketingVersion": (pre.get("attributes") or {}).get("version"),
            "buildNumber": (b.get("attributes") or {}).get("version"),
            "processingState": (b.get("attributes") or {}).get("processingState"),
        })
    step("group_builds", error=group_err, count=len(group_rows), builds=group_rows)

    builds, included_list = list_builds()
    included = included_map(included_list)
    summaries = [describe(b, included, group_ids) for b in builds]
    SUMMARY["builds"] = summaries
    step("builds", count=len(summaries), builds=summaries)

    prereleases, pre_err = list_prerelease_versions()
    step("preReleaseVersions", error=pre_err, count=len(prereleases), versions=prereleases)

    if not summaries:
        uploads, up_err, up_path = list_build_uploads()
        step("buildUploads", error=up_err, path=up_path, count=len(uploads), uploads=uploads)
        if not uploads:
            log("No builds and no buildUploads visible. Codemagic's upload may not have reached App Store Connect.")
    else:
        uploads, up_err, up_path = list_build_uploads()
        step("buildUploads", error=up_err, path=up_path, count=len(uploads), uploads=uploads)

    diagnosis = simulate_old_lookup(builds, included)
    step("old_lookup_diagnosis", **diagnosis)
    if diagnosis["would_have_matched"]:
        log("The earlier finder would have matched a build; a transient miss or race is more likely.")
    else:
        log("The earlier finder would still return null on this data. See old_lookup_diagnosis.")

    candidates, target = pick_build_2(summaries)
    step("target_build_2", expectedCommit=EXPECTED_COMMIT, expectedMarketing=EXPECTED_MARKETING,
         candidates=candidates, selected=target)
    if not target:
        log(
            f"Build number {TARGET_BUILD_NUMBER} is not in the builds list. "
            "If Codemagic build #2's post-processing upload failed, it will not appear here. "
            "This script cannot read Codemagic logs from the repo."
        )
    apply_approved_fixes(target, group_ids)

    if target:
        # Final snapshot of build 2
        try:
            fresh = ops.call(
                "GET",
                f"/v1/builds/{target['id']}",
                query={"include": "buildBetaDetail,betaGroups,preReleaseVersion"},
            )
            inc = included_map(fresh.get("included") or [])
            gb2, _, _ = list_group_builds()
            final = describe(fresh.get("data") or {}, inc, {b["id"] for b in gb2})
            step("final_build_2", build=final)
        except ops.AscError as e:
            step("final_build_2", error=f"HTTP {e.status}: {e.detail}")

    write_summary(ok=True)
    log("DONE. Writes this run: " + json.dumps(SUMMARY["writes"], default=str))


if __name__ == "__main__":
    try:
        main()
    except ops.AscError as e:
        fail(f"App Store Connect API error ({e})")
