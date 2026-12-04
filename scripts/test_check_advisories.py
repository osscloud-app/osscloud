"""Tests for scripts/check-advisories.py: python3 -m unittest discover -s scripts -p 'test_*.py'"""
import datetime
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("check_advisories", Path(__file__).with_name("check-advisories.py"))
ca = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ca)

NOW = datetime.datetime(2026, 12, 3, 13, 17, tzinfo=datetime.timezone.utc)  # a Thursday


def vulns(*pairs):
    return [{"vulnerable_version_range": r, "patched_versions": p} for r, p in pairs]


ASTERISK = vulns(("<= 20.20.0", "20.20.1"), ("<= 21.12.2", "21.12.3"), ("<= 22.10.0", "22.10.1"),
                 ("<= 23.4.0", "23.4.1"), ("<= 22.8-cert2", "22.8-cert3"))
N8N = vulns(("< 2.50.2", ">= 2.50.2"), ("< 2.49.7", ">= 2.49.7"), ("< 3.4.1", ">= 3.4.1"))
AUTHENTIK = vulns(("<= 2026.5.8", "2026.5.9"), ("<= 2026.8.6", "2026.8.7"))
PLANE = vulns(("<= 1.5.0", "1.5.1"))
TABLES_PIN = "release.2026-11-26T03-09-42Z.1729"


def teable(tag):
    return vulns((f"< {tag}", tag))


class Verdict(unittest.TestCase):
    def test_asterisk_fixed_on_our_major(self):
        self.assertEqual(ca.verdict("22.12.0", ASTERISK), "no")

    def test_asterisk_below_the_fix_on_our_major(self):
        self.assertEqual(ca.verdict("22.9.0", ASTERISK), "yes")

    def test_certified_lines_are_not_fixes(self):
        self.assertEqual(ca.fixed_versions(vulns(("<= 22.8-cert2", "22.8-cert3"))), [])

    def test_fix_above_us_on_our_major_leaves_it_to_the_ranges(self):
        v = vulns(("<= 22.10.0", "22.10.1"), ("<= 22.13.1", "22.13.2"))
        self.assertEqual(ca.verdict("22.12.0", v), "yes")

    def test_n8n_fix_on_our_minor_above_us(self):
        self.assertEqual(ca.verdict("2.50.0", N8N), "yes")

    def test_n8n_at_the_fix_on_our_minor(self):
        self.assertEqual(ca.verdict("2.50.2", N8N), "no")

    def test_plane(self):
        self.assertEqual(ca.verdict("v1.5.0", PLANE), "yes")
        self.assertEqual(ca.verdict("v1.5.1", PLANE), "no")

    def test_authentik(self):
        self.assertEqual(ca.verdict("2026.8.5", AUTHENTIK), "yes")
        self.assertEqual(ca.verdict("2026.8.7", AUTHENTIK), "no")


class Teable(unittest.TestCase):
    def test_vtuple_is_the_date_and_time(self):
        self.assertEqual(ca.vtuple(TABLES_PIN), (2026, 11, 26, 3, 9, 42))

    def test_older_fix_counts_as_fixed(self):
        self.assertEqual(ca.verdict(TABLES_PIN, teable("release.2026-10-12T12-45-53Z.3331")), "no")

    def test_newer_fix_is_affected(self):
        self.assertEqual(ca.verdict(TABLES_PIN, teable("release.2026-11-26T23-38-15Z.4093")), "yes")

    def test_build_number_is_ignored(self):
        self.assertEqual(ca.verdict(TABLES_PIN, teable("release.2026-11-26T03-09-42Z.9999")), "no")

    def test_range_without_a_fix(self):
        v = vulns(("< release.2026-11-27T00-00-00Z.1", ""))
        self.assertEqual(ca.verdict(TABLES_PIN, v), "yes")


def finding(var, version, ghsa, severity="high"):
    return {"var": var, "version": version, "id": ghsa, "cve": "", "severity": severity, "summary": f"summary {ghsa}",
            "url": f"https://github.com/advisories/{ghsa}", "fixed": "9.9.9", "published": "2026-11-01", "certain": True}


def issue(number, title, state="OPEN", labels=("security",), body=""):
    return {"number": number, "title": title, "state": state, "body": body, "labels": [{"name": x} for x in labels]}


def plan(findings=(), ups=(), issues=(), reviewed=(), skip_apps=(), skip_ups=(), checked=("advisories", "upstream"),
         pins=None):
    return ca.plan_issues(list(findings), list(ups), list(issues), set(reviewed), set(skip_apps), set(skip_ups),
                          set(checked), pins or {}, NOW)


class Issues(unittest.TestCase):
    def test_one_issue_per_pin_titled_by_the_highest_severity(self):
        fs = [finding("AUTHENTIK_VERSION", "2026.8.5", "GHSA-aaaa-aaaa-aaaa", "high"),
              finding("AUTHENTIK_VERSION", "2026.8.5", "GHSA-bbbb-bbbb-bbbb", "critical")]
        (a,) = plan(fs)
        self.assertEqual(a["do"], "open")
        self.assertEqual(a["title"], "security(critical): authentik AUTHENTIK_VERSION=2026.8.5: 2 advisories")
        self.assertEqual(a["labels"], {"security", "security/critical"})
        self.assertIn("- [ ] [GHSA-bbbb-bbbb-bbbb]", a["body"])
        self.assertIn("deadline=2026-12-04T13:17Z", a["body"])
        self.assertEqual(ca.classify(a["title"]), ("group", "AUTHENTIK_VERSION=2026.8.5", "authentik"))

    def test_medium_waits_for_the_next_weekly_release(self):
        (a,) = plan([finding("PLANE_VERSION", "v1.5.0", "GHSA-cccc-cccc-cccc", "medium")])
        self.assertIn("deadline=2026-12-07T23:59Z", a["body"])

    def test_new_advisory_for_the_same_pin_edits_and_keeps_ticks(self):
        old = [finding("N8N_VERSION", "2.50.0", "GHSA-aaaa-aaaa-aaaa")]
        (opened,) = plan(old)
        body = opened["body"].replace("- [ ] [GHSA-aaaa", "- [x] [GHSA-aaaa")
        existing = issue(500, opened["title"], body=body, labels=("security", "security/high"))
        new = old + [finding("N8N_VERSION", "2.50.0", "GHSA-bbbb-bbbb-bbbb", "critical")]
        (a,) = plan(new, issues=[existing])
        self.assertEqual((a["do"], a["number"], a["new"]), ("edit", 500, ["GHSA-bbbb-bbbb-bbbb"]))
        self.assertIn("- [x] [GHSA-aaaa", a["body"])
        self.assertEqual(a["add"], {"security/critical"})
        self.assertEqual(a["remove"], {"security/high"})
        self.assertEqual(plan(old, issues=[issue(500, opened["title"], body=opened["body"],
                                                 labels=("security", "security/high"))]), [])

    def test_new_pin_opens_a_new_issue_and_closes_the_old(self):
        (opened,) = plan([finding("N8N_VERSION", "2.50.0", "GHSA-aaaa-aaaa-aaaa")])
        existing = issue(500, opened["title"], body=opened["body"])
        acts = plan([finding("N8N_VERSION", "2.50.1", "GHSA-bbbb-bbbb-bbbb")], issues=[existing],
                    pins={"N8N_VERSION": "2.50.1"})
        self.assertEqual([a["do"] for a in acts], ["open", "close"])
        self.assertIn("`N8N_VERSION=2.50.1`", acts[1]["reason"])

    def test_old_per_advisory_issues_fold_into_the_group_or_close(self):
        olds = [issue(303, "security(high): tables GHSA-2x54-j85v-rhw4 Base import"),
                issue(304, "security(high): tables GHSA-qfcw-c8c7-m94m Something")]
        acts = plan([finding("TABLES_VERSION", TABLES_PIN, "GHSA-qfcw-c8c7-m94m")], issues=olds,
                    pins={"TABLES_VERSION": TABLES_PIN})
        self.assertEqual([(a["do"], a.get("number")) for a in acts], [("open", None), ("close", 304), ("close", 303)])
        self.assertEqual(acts[1]["into"], f"TABLES_VERSION={TABLES_PIN}")
        self.assertIn("No longer reported", acts[2]["reason"])

    def test_deadline_carries_over_from_folded_issues(self):
        old = issue(175, "security(high): n8n GHSA-w6f8-8qh4-h3j4 Old")
        old["createdAt"] = "2026-11-21T13:17:00Z"
        fs = [finding("N8N_VERSION", "2.47.7", "GHSA-w6f8-8qh4-h3j4", "high"),
              finding("N8N_VERSION", "2.47.7", "GHSA-g45f-rmpv-24vc", "medium")]
        opened = plan(fs, issues=[old])[0]
        self.assertIn("deadline=2026-11-28T13:17Z", opened["body"])
        self.assertIn("seen=GHSA-w6f8-8qh4-h3j4@2026-11-21T13:17Z,GHSA-g45f-rmpv-24vc@2026-12-03T13:17Z", opened["body"])
        self.assertIn("(GHSA-w6f8-8qh4-h3j4, high: patch within 7 days, first reported 2026-11-21)", opened["body"])

    def test_deadline_carries_over_into_an_existing_group(self):
        fs = [finding("N8N_VERSION", "2.47.7", "GHSA-w6f8-8qh4-h3j4", "high")]
        before = ca.group_body("N8N_VERSION=2.47.7", fs, "", NOW)
        before = ca.MARKER.sub(f"<!-- check-advisories key=N8N_VERSION=2.47.7 severity=high since=2026-12-03T13:17Z "
                               f"deadline=2026-12-10T13:17Z -->", before)
        group = issue(463, ca.group_title("N8N_VERSION=2.47.7", fs), body=before, labels=("security", "security/high"))
        old = issue(175, "security(high): n8n GHSA-w6f8-8qh4-h3j4 Old", "CLOSED", ("security", "auto-closed"))
        old["createdAt"] = "2026-11-21T13:17:00Z"
        (a,) = plan(fs, issues=[group, old])
        self.assertEqual((a["do"], a["number"], a["new"]), ("edit", 463, []))
        self.assertIn("deadline=2026-11-28T13:17Z", a["body"])

    def test_a_later_advisory_keeps_its_own_start(self):
        key = "AUTHENTIK_VERSION=2026.8.5"
        a = finding("AUTHENTIK_VERSION", "2026.8.5", "GHSA-aaaa-aaaa-aaaa", "medium")
        c = finding("AUTHENTIK_VERSION", "2026.8.5", "GHSA-cccc-cccc-cccc", "critical")
        first = ca.group_body(key, [a], "", NOW - datetime.timedelta(days=2))
        later = ca.group_body(key, [c, a], first, NOW)
        self.assertIn("deadline=2026-12-04T13:17Z", later)
        self.assertIn("GHSA-aaaa-aaaa-aaaa@2026-12-01T13:17Z", later)
        self.assertEqual(ca.group_body(key, [c, a], later, NOW + datetime.timedelta(days=1)), later)

    def test_reviewed_advisory_closes_with_the_reason(self):
        acts = plan(issues=[issue(410, "security(high): asterisk GHSA-h5hv-jmgj-92q2 Something")],
                    reviewed={"GHSA-h5hv-jmgj-92q2"}, pins={"ASTERISK_VERSION": "22.12.0"})
        self.assertEqual(acts[0]["do"], "close")
        self.assertIn("`ASTERISK_VERSION=22.12.0`", acts[0]["reason"])
        self.assertIn("ops/advisories-reviewed.tsv: GHSA-h5hv-jmgj-92q2", acts[0]["reason"])

    def test_failed_app_is_left_alone(self):
        olds = [issue(410, "security(high): asterisk GHSA-h5hv-jmgj-92q2 Something")]
        self.assertEqual(plan(issues=olds, skip_apps={"asterisk"}), [])
        self.assertEqual(plan(issues=olds, checked={"upstream"}), [])

    def test_hand_closed_stays_closed_auto_closed_reopens(self):
        f = [finding("PLANE_VERSION", "v1.5.0", "GHSA-cccc-cccc-cccc")]
        (opened,) = plan(f)
        self.assertEqual(plan(f, issues=[issue(9, opened["title"], "CLOSED", body=opened["body"])]), [])
        (a,) = plan(f, issues=[issue(9, opened["title"], "CLOSED", ("security", "security/high", "auto-closed"),
                                     opened["body"])])
        self.assertTrue(a["reopen"])
        self.assertEqual(a["remove"], {"auto-closed"})
        self.assertEqual(plan(f, issues=[issue(7, "security(high): plane GHSA-cccc-cccc-cccc Old", "CLOSED")]), [])

    def test_upstream_findings_open_and_close(self):
        up = {"id": "upstream-shlink-single-maintainer", "name": "shlink", "kind": "activity", "summary": "shlink: one person",
              "url": "https://example.com", "pins": "LINKS_VERSION=4.0.0"}
        (a,) = plan(ups=[up])
        self.assertEqual(a["do"], "open")
        self.assertEqual(ca.classify(a["title"]), ("upstream", up["id"], None))
        existing = issue(379, a["title"], labels=("upstream",))
        self.assertEqual(plan(ups=[up], issues=[existing]), [])
        (c,) = plan(issues=[existing], pins={"LINKS_VERSION": "4.1.0"})
        self.assertEqual(c["do"], "close")
        self.assertIn("`LINKS_VERSION=4.1.0`", c["reason"])
        self.assertEqual(plan(issues=[existing], skip_ups={"shlink"}), [])

    def test_other_issues_are_ignored(self):
        others = [issue(12, "Image scan: critical CVEs with fixes"), issue(6, "Dependency Dashboard", labels=())]
        self.assertEqual(plan(issues=others), [])


class Digest(unittest.TestCase):
    DASHBOARD = (
        "## Pending Approval\n\nThe following branches are pending approval.\n\n"
        " - [ ] <!-- approve-branch=renovate/n8nio-n8n-3.x -->Update n8nio/n8n Docker tag to v3\n"
        " - [ ] <!-- approve-all-pending-prs -->🔐 **Create all pending approval PRs at once** 🔐\n\n"
        "## Awaiting Schedule\n\n - [ ] <!-- unschedule-branch=renovate/x -->Update x to v2\n"
    )

    def test_pending_majors(self):
        self.assertEqual(ca.pending_majors(self.DASHBOARD), ["Update n8nio/n8n Docker tag to v3"])

    def test_text(self):
        (opened,) = plan([finding("AUTHENTIK_VERSION", "2026.8.5", "GHSA-bbbb-bbbb-bbbb", "critical")])
        issues = [
            {"number": 501, "title": opened["title"], "body": opened["body"], "html_url": "u501", "labels": []},
            {"number": 175, "title": "security(high): n8n GHSA-w6f8-8qh4-h3j4 Old", "body": "", "html_url": "u175",
             "labels": [{"name": "security/high"}], "created_at": "2026-11-21T13:17:00Z"},
            {"number": 12, "title": "Image scan: critical CVEs with fixes", "body": "", "html_url": "u12", "labels": []},
        ]
        prs = [{"number": 48, "title": "Update n8n", "html_url": "p48", "labels": [{"name": "upgrade"}]}]
        text = ca.digest_text(prs, issues, {"body": self.DASHBOARD, "html_url": "d6"}, NOW + datetime.timedelta(days=4))
        self.assertIn("[#48](p48) Update n8n", text)
        self.assertIn("[#501](u501) " + opened["title"] + ": overdue by 3 days", text)
        self.assertIn("[#175](u175) security(high): n8n GHSA-w6f8-8qh4-h3j4 Old: overdue by 9 days", text)
        self.assertIn("[#12](u12) Image scan: critical CVEs with fixes: no deadline", text)
        self.assertIn("- Update n8nio/n8n Docker tag to v3", text)


if __name__ == "__main__":
    unittest.main()
