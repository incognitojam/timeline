import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from edge_build import Refusal, check_appcast, edge_version, feed_build, offered_build, payload_action, payload_build, payload_prune_plan, prune_plan, publish_action


SCRIPT = Path(__file__).with_name("edge_build.py")
TAG = "nightly"


def dmg(build, version="0.21.1"):
    return f"Timeline-{version}-edge.{build}-macos-arm64.dmg"


def build_assets(*builds):
    return [name for build in builds for name in (dmg(build), dmg(build) + ".sha256")]


def payload(build, version="0.21.1"):
    return f"timeline-service-{version}-edge.{build}.tar.gz"


def release(names, **overrides):
    return {"tag_name": TAG, "prerelease": True, "draft": False, "assets": [{"name": name} for name in names], **overrides}


class EdgeVersionTests(unittest.TestCase):
    def test_names_the_next_patch_with_the_build(self):
        self.assertEqual(edge_version("0.21.0", "1347"), "0.21.1-edge.1347")
        self.assertEqual(edge_version("1.9.9", "2000"), "1.9.10-edge.2000")

    def test_refuses_bad_inputs(self):
        for version, build in (("0.21.1-edge.1347", "1348"), ("0.21", "1"), ("0.21.0", "0"), ("0.21.0", "01"), ("0.21.0", "")):
            with self.subTest(version=version, build=build), self.assertRaises(Refusal):
                edge_version(version, build)


class PrunePlanTests(unittest.TestCase):
    def test_first_full_update_expires_five_images_and_ignores_legacy_deltas(self):
        names = ["appcast.xml", "Timeline1345-1344.delta", *build_assets(*range(1341, 1347))]
        self.assertEqual(prune_plan(release(names), TAG, 1346), build_assets(*range(1341, 1346)))
        self.assertEqual(prune_plan(release(["appcast.xml", "Timeline1345-1344.delta", *build_assets(1346)]), TAG, 1346), [])

    def test_orders_builds_numerically(self):
        names = ["appcast.xml", *build_assets(1000, 999, 1001)]
        self.assertEqual(prune_plan(release(names), TAG, 1001), build_assets(999, 1000))

    def test_deletes_nothing_with_few_builds(self):
        self.assertEqual(prune_plan(release(["appcast.xml", *build_assets(1347)]), TAG, 1347), [])

    def test_a_version_bump_does_not_reorder_builds(self):
        names = ["appcast.xml", dmg(1340, "0.21.1"), dmg(1340, "0.21.1") + ".sha256"]
        names += [name for build in range(1341, 1346) for name in (dmg(build, "0.22.1"), dmg(build, "0.22.1") + ".sha256")]
        self.assertEqual(prune_plan(release(names), TAG, 1345), names[1:-2])

    def test_refuses_anything_but_the_published_rolling_prerelease(self):
        names = ["appcast.xml", *build_assets(1346)]
        self.assertEqual(prune_plan(release(names), TAG, 1346), [])
        for name, value in {
            "stable release": release(names, prerelease=False),
            "draft": release(names, draft=True),
            "other tag": release(names, tag_name="v0.21.0"),
            "missing flags": {"tag_name": TAG, "assets": []},
            "string flag": release(names, prerelease="true"),
            "not an object": [release(names)],
            "no asset list": release(names, assets=None),
        }.items():
            with self.subTest(name), self.assertRaises(Refusal):
                prune_plan(value, TAG, 1346)

    def test_refuses_unexpected_assets(self):
        unexpected = [
            "Timeline-0.20.1-nightly.20261118-macos-arm64.dmg",
            "Timeline-0.21.1-edge.1340-macos-x86_64.dmg",
            "Timeline-0.21.1-edge.01340-macos-arm64.dmg",
            "Timeline-0.21.0-macos-arm64.dmg",
            "timeline-0.21.1-edge.1340-macos-arm64.dmg",
            "Timeline-0.21.1-edge.1340-macos-arm64.dmg.bak",
            "Timeline1345-1346.delta",
            "Timeline9999-1340.delta",
            "appcast.xml.old",
            "notes.md",
            "",
        ]
        for name in unexpected:
            with self.subTest(name=name), self.assertRaises(Refusal):
                prune_plan(release(["appcast.xml", name, *build_assets(1346)]), TAG, 1346)

    def test_refuses_inconsistent_state(self):
        cases = {
            "no feed": release(build_assets(1345, 1346)),
            "feed not at the newest DMG": release(["appcast.xml", *build_assets(1345, 1346)]),
            "current DMG missing": release(["appcast.xml", *build_assets(1345)]),
            "no DMGs": release(["appcast.xml"]),
            "duplicate name": release(["appcast.xml", *build_assets(1346), dmg(1346)]),
            "asset without a name": {**release(["appcast.xml", dmg(1346)]), "assets": [{"name": "appcast.xml"}, {"size": 1}]},
            "orphan checksums push out the only DMG": release(["appcast.xml", *build_assets(1340), *[dmg(build) + ".sha256" for build in range(1341, 1346)]]),
            "current build only a checksum": release(["appcast.xml", *build_assets(1345), dmg(1346) + ".sha256"]),
            "DMG without a checksum": release(["appcast.xml", *build_assets(1345), dmg(1346)]),
            "orphan checksum beside a valid newest DMG": release(["appcast.xml", *build_assets(1346), dmg(1340) + ".sha256"]),
            "stray checksum file": release(["appcast.xml", *build_assets(1346), "notes.sha256"]),
            "two DMGs for one build": release(["appcast.xml", *build_assets(1346), dmg(1346, "0.22.1"), dmg(1346, "0.22.1") + ".sha256"]),
        }
        current = {"feed not at the newest DMG": 1345, "orphan checksums push out the only DMG": 1345}
        for name, value in cases.items():
            with self.subTest(name), self.assertRaises(Refusal):
                prune_plan(value, TAG, current.get(name, 1346))

    def test_leaves_service_payloads_to_their_own_workflow(self):
        names = ["appcast.xml", "service-payload.json", *build_assets(1345, 1346), *map(payload, (1340, 1341, 1342, 1343, 1347))]
        self.assertEqual(prune_plan(release(names), TAG, 1346), build_assets(1345))

    def test_refuses_unexpected_payload_assets(self):
        for name in [
            "timeline-service-0.21.1-edge.1347.tar.gz.bak",
            "timeline-service-0.21.1.tar.gz",
            "timeline-service-0.21.1-edge.01347.tar.gz",
            "service-payload.json.old",
            "service-payload.json.sha256",
        ]:
            with self.subTest(name=name), self.assertRaises(Refusal):
                prune_plan(release(["appcast.xml", name, *build_assets(1346)]), TAG, 1346)
        with self.assertRaises(Refusal):
            prune_plan(release(["appcast.xml", *build_assets(1346), payload(1347), payload(1347, "0.22.1")]), TAG, 1346)

    def test_refuses_more_deletions_than_a_normal_build(self):
        names = ["appcast.xml", *build_assets(*range(1300, 1311))]
        with self.assertRaises(Refusal):
            prune_plan(release(names), TAG, 1310)



class PayloadBuildTests(unittest.TestCase):
    def test_is_the_newest_payload_archive_or_zero(self):
        self.assertEqual(payload_build(release(["appcast.xml", *build_assets(1350), payload(1347), payload(1349, "0.22.1")]), TAG), 1349)
        self.assertEqual(payload_build(release(["appcast.xml", *build_assets(1350)]), TAG), 0)

    def test_refuses_another_release(self):
        with self.assertRaises(Refusal):
            payload_build(release([payload(1347)], prerelease=False), TAG)


class PayloadPrunePlanTests(unittest.TestCase):
    def test_keeps_the_newest_three(self):
        names = ["appcast.xml", "service-payload.json", *build_assets(1346), *map(payload, (1352, 1348, 1350, 1347, 1351))]
        self.assertEqual(payload_prune_plan(release(names), TAG, payload(1352)), [payload(1347), payload(1348)])
        few = ["service-payload.json", payload(1347), payload(1348)]
        self.assertEqual(payload_prune_plan(release(few), TAG, payload(1348)), [])

    def test_ignores_dmgs_mid_upload_or_removal_and_legacy_deltas(self):
        for dmg_assets in ([dmg(1346)], [dmg(1346) + ".sha256"], build_assets(1346)):
            names = ["service-payload.json", *dmg_assets, "Timeline1346-1345.delta", *map(payload, (1347, 1348, 1349, 1350))]
            with self.subTest(dmg_assets=dmg_assets):
                self.assertEqual(payload_prune_plan(release(names), TAG, payload(1350)), [payload(1347)])

    def test_refuses_unless_the_live_archive_is_the_newest(self):
        names = ["service-payload.json", payload(1347), payload(1348)]
        for live in (payload(1347), payload(1349), "service-payload.json"):
            with self.subTest(live=live), self.assertRaises(Refusal):
                payload_prune_plan(release(names), TAG, live)
        with self.assertRaises(Refusal):
            payload_prune_plan(release([payload(1347), payload(1348)]), TAG, payload(1348))

    def test_refuses_unexpected_assets_and_mass_deletion(self):
        for name in ["timeline-service-0.21.1-edge.1347.tar.gz.bak", "service-payload.json.old", "notes.txt", "Timeline-0.21.0-macos-arm64.dmg"]:
            with self.subTest(name=name), self.assertRaises(Refusal):
                payload_prune_plan(release(["service-payload.json", name, payload(1350)]), TAG, payload(1350))
        many = ["service-payload.json", *map(payload, range(1340, 1350))]
        with self.assertRaises(Refusal):
            payload_prune_plan(release(many), TAG, payload(1349))
        with self.assertRaises(Refusal):
            payload_prune_plan(release(["service-payload.json", payload(1350), payload(1350, "0.22.1")]), TAG, payload(1350))

def feed(build):
    return APPCAST.replace("1347", str(build))


class OfferedBuildTests(unittest.TestCase):
    def test_is_the_feed_build_when_there_is_a_feed(self):
        self.assertEqual(offered_build(release(["appcast.xml", *build_assets(1346, 1347)]), TAG, feed(1346)), 1346)

    def test_is_the_newest_dmg_without_a_feed(self):
        self.assertEqual(offered_build(release(build_assets(1345, 1346)), TAG, None), 1346)
        self.assertEqual(offered_build(release([]), TAG, None), 0)

    def test_ignores_unrecognised_assets(self):
        self.assertEqual(offered_build(release(["notes.md", dmg(1350) + ".sha256", *build_assets(1346)]), TAG, None), 1346)

    def test_refuses_another_release(self):
        for value in (release([], prerelease=False), release([], draft=True), release([], tag_name="v0.21.0")):
            with self.subTest(value=value), self.assertRaises(Refusal):
                offered_build(value, TAG, None)


class PublishActionTests(unittest.TestCase):
    def test_uploads_a_build_newer_than_everything(self):
        self.assertEqual(publish_action(release(["appcast.xml", *build_assets(1346)]), TAG, feed(1346), 1347), "upload")

    def test_retries_over_its_own_dmg_from_an_earlier_attempt(self):
        self.assertEqual(publish_action(release(["appcast.xml", *build_assets(1346, 1347)]), TAG, feed(1346), 1347), "upload")

    def test_restores_a_missing_feed_from_the_newest_build(self):
        self.assertEqual(publish_action(release(build_assets(1346, 1347)), TAG, None, 1347), "upload")

    def test_skips_the_upload_when_the_feed_already_offers_the_build(self):
        self.assertEqual(publish_action(release(["appcast.xml", *build_assets(1346, 1347)]), TAG, feed(1347), 1347), "published")

    def test_ignores_unrecognised_assets(self):
        self.assertEqual(publish_action(release(["appcast.xml", "notes.md", *build_assets(1346)]), TAG, feed(1346), 1347), "upload")

    def test_never_goes_back(self):
        cases = {
            "feed is newer": (release(["appcast.xml", *build_assets(1348)]), feed(1348)),
            "feed is newer than any DMG": (release(["appcast.xml", *build_assets(1346)]), feed(1348)),
            "a newer DMG without a feed": (release(build_assets(1348)), None),
            "a newer DMG beside the feed": (release(["appcast.xml", *build_assets(1346, 1348)]), feed(1346)),
            "stable release": (release(["appcast.xml"], prerelease=False), feed(1346)),
        }
        for name, (value, current) in cases.items():
            with self.subTest(name), self.assertRaises(Refusal):
                publish_action(value, TAG, current, 1347)


class PayloadActionTests(unittest.TestCase):
    def test_uploads_a_payload_newer_than_any_on_the_release(self):
        self.assertEqual(payload_action(release(["appcast.xml", *build_assets(1346)]), TAG, 1347), "upload")
        self.assertEqual(payload_action(release(["service-payload.json", payload(1346)]), TAG, 1347), "upload")
        self.assertEqual(payload_action(release([payload(1346), *build_assets(1350)]), TAG, 1347), "upload")

    def test_never_replaces_or_goes_back(self):
        for value in (release([payload(1347)]), release([payload(1348)]), release([payload(1346), payload(1348)]), release([], prerelease=False)):
            with self.subTest(value=value), self.assertRaises(Refusal):
                payload_action(value, TAG, 1347)


APPCAST = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
    <channel>
        <title>Timeline</title>
        <item>
            <title>0.21.1-edge.1347</title>
            <sparkle:version>1347</sparkle:version>
            <sparkle:shortVersionString>0.21.1-edge.1347</sparkle:shortVersionString>
            <enclosure url="https://github.com/example/timeline/releases/download/nightly/Timeline-0.21.1-edge.1347-macos-arm64.dmg" length="1" type="application/octet-stream" sparkle:edSignature="c2lnbmF0dXJl"/>
        </item>
    </channel>
</rss>
"""
VERSION = "0.21.1-edge.1347"


class AppcastTests(unittest.TestCase):
    def test_delta_must_match_retained_source_and_local_file(self):
        name = "Timeline1347-1346.delta"
        enclosure = f'<enclosure url="https://github.com/example/timeline/releases/download/v0.21.1/{name}" length="3" sparkle:deltaFrom="1346" sparkle:edSignature="sig"/>'
        def check(element, directory, sources=(1346,)):
            xml = APPCAST.replace(VERSION, "0.21.1").replace("/nightly/", "/v0.21.1/").replace("</item>", f"<sparkle:deltas>{element}</sparkle:deltas></item>")
            return check_appcast(xml, "example/timeline", "v0.21.1", "0.21.1", 1, directory, sources, 1347)
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / name).write_bytes(b"abc")
            self.assertEqual(check(enclosure, directory), [name])
            for invalid in (enclosure.replace("/v0.21.1/", "/other/"), enclosure.replace('length="3"', 'length="1"'),
                            enclosure.replace('="sig"', '=""'), enclosure * 2):
                with self.subTest(invalid=invalid), self.assertRaises(Refusal):
                    check(invalid, directory)
            with self.assertRaises(Refusal):
                check(enclosure, directory, ())

    def test_stable_feed_matches_release_tag_and_bundle_build(self):
        xml = APPCAST.replace(VERSION, "0.21.1").replace("/nightly/", "/v0.21.1/")
        check_appcast(xml, "example/timeline", "v0.21.1", "0.21.1", 1, build=1347)
        for tag, build in (("v0.21.0", 1347), ("v0.21.1", 1346)):
            with self.assertRaises(Refusal):
                check_appcast(xml, "example/timeline", tag, "0.21.1", 1, build=build)

    def test_reads_the_offered_build(self):
        self.assertEqual(feed_build(APPCAST), 1347)

    def test_accepts_the_signed_edge_item(self):
        check_appcast(APPCAST, "example/timeline", TAG, VERSION, 1)

    def test_refuses_feeds_for_anything_else(self):
        cases = {
            "other build": (APPCAST, VERSION.replace("1347", "1348")),
            "other release": (APPCAST.replace("download/nightly/", "download/v0.21.0/"), VERSION),
            "other repository": (APPCAST.replace("example/timeline", "other/timeline"), VERSION),
            "unsigned": (APPCAST.replace(' sparkle:edSignature="c2lnbmF0dXJl"', ""), VERSION),
            "two items": (APPCAST.replace("</channel>", "<item/></channel>"), VERSION),
            "edge delta": (APPCAST.replace("</item>", '<sparkle:deltas><enclosure sparkle:deltaFrom="1346"/></sparkle:deltas></item>'), VERSION),
            "not a DMG": (APPCAST.replace("arm64.dmg", "arm64.zip"), VERSION),
            "stable version": (APPCAST, "0.21.0"),
            "not XML": ("<rss", VERSION),
        }
        for name, (xml, version) in cases.items():
            with self.subTest(name), self.assertRaises(Refusal):
                check_appcast(xml, "example/timeline", TAG, version, 1)
        with self.assertRaises(Refusal):
            check_appcast(APPCAST, "example/timeline", TAG, VERSION, 2)

    def test_feed_build_refuses_a_feed_without_one(self):
        for xml in (APPCAST.replace("<sparkle:version>1347</sparkle:version>", ""), APPCAST.replace(">1347</sparkle:version>", ">abc</sparkle:version>"), "<rss/>"):
            with self.subTest(xml=xml[-40:]), self.assertRaises(Refusal):
                feed_build(xml)


class CommandLineTests(unittest.TestCase):
    def run_script(self, *args):
        return subprocess.run([sys.executable, "-B", str(SCRIPT), *args], capture_output=True, text=True)

    def test_prune_plan_prints_nothing_and_fails_on_bad_input(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "release.json")
            path.write_text(json.dumps(release(["appcast.xml", "Timeline-0.21.0-macos-arm64.dmg", *build_assets(*range(1340, 1347))])))
            result = self.run_script("prune-plan", str(path), "--tag", TAG, "--current", "1346")
            self.assertEqual((result.returncode, result.stdout), (1, ""))
            path.write_text("not json")
            result = self.run_script("prune-plan", str(path), "--tag", TAG, "--current", "1346")
            self.assertEqual((result.returncode, result.stdout), (1, ""))

    def test_prune_plan_prints_one_name_per_line(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "release.json")
            path.write_text(json.dumps(release(["appcast.xml", *build_assets(1340, 1345)])))
            result = self.run_script("prune-plan", str(path), "--tag", TAG, "--current", "1345")
            self.assertEqual((result.returncode, result.stdout), (0, f"{dmg(1340)}\n{dmg(1340)}.sha256\n"))

    def test_payload_commands(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "release.json")
            path.write_text(json.dumps(release(["service-payload.json", *map(payload, (1347, 1348, 1349, 1350))])))
            self.assertEqual(self.run_script("payload-build", str(path), "--tag", TAG).stdout, "1350\n")
            result = self.run_script("payload-prune-plan", str(path), "--tag", TAG, "--live", payload(1350))
            self.assertEqual((result.returncode, result.stdout), (0, f"{payload(1347)}\n"))
            result = self.run_script("payload-prune-plan", str(path), "--tag", TAG, "--live", payload(1349))
            self.assertEqual((result.returncode, result.stdout), (1, ""))

    def test_version_command(self):
        self.assertEqual(self.run_script("version", "0.21.0", "1347").stdout, "0.21.1-edge.1347\n")


if __name__ == "__main__":
    unittest.main()
