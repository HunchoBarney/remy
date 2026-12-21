#!/usr/bin/env python3
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
VOSK = ROOT / "ThirdParty/Vosk/fetch.sh"
WEBRTC = ROOT / "ThirdParty/WebRTC/fetch.py"
SPARKLE = ROOT / "scripts/release/fetch-sparkle-tools.sh"
SIGNER = ROOT / "scripts/sign-app.sh"
DLV = "com.apple.security.cs.disable-library-validation"


def run(*args, env=None):
    if args[0] == "bash":
        args = (shutil.which("bash"), *(arg.as_posix() if isinstance(arg, Path) else arg for arg in args[1:]))
    return subprocess.run(args, env=env, capture_output=True, text=True, cwd=ROOT)


def pin(path, name):
    return re.search(fr'^{name}\s*=\s*"([0-9a-f]+)"$', path.read_text(encoding="utf-8"),
                     re.MULTILINE).group(1)


class VendorTrustTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="remy-vendor-fixture-")
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        curl = self.work / "curl"
        curl.write_bytes(b"#!/bin/bash\necho 'fixture: network disabled' >&2\nexit 1\n")
        curl.chmod(0o755)
        self.offline = dict(os.environ, https_proxy="http://127.0.0.1:1")

    def run_offline_bash(self, *args):
        return run("bash", "-c", 'fixture="$(cd "$1" && pwd)" && shift || exit 64; '
                   'export PATH="$fixture:$PATH"; [ "$(command -v curl)" = "$fixture/curl" ] || exit 64; '
                   'exec bash "$@"', "_", self.work, *args, env=self.offline)

    def test_vosk_refuses_wrong_bytes_despite_matching_stamp(self):
        dest = self.work / "Vosk"
        (dest / "model").mkdir(parents=True)
        (dest / "libvosk.dylib").write_bytes(b"fixture bytes, not a library")
        pins = [pin(VOSK, name) for name in ("WHEEL_SHA256", "MODEL_SHA256")]
        (dest / ".pinned").write_bytes((" ".join(pins) + "\n").encode())
        for args, message in (((dest,), "changed after it was fetched"),
                              (("--verify", dest), "differs from the pinned build")):
            with self.subTest(args=args):
                result = self.run_offline_bash(VOSK, *args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)

    def test_vosk_model_tree_binds_names_and_bytes(self):
        fixture = self.work / "model"
        fixture.mkdir()
        (fixture / "fixture.txt").write_bytes(b"model fixture")
        file_hash = hashlib.sha256(b"model fixture").hexdigest()
        expected = hashlib.sha256(f"F fixture.txt {file_hash}\n".encode()).hexdigest()
        result = run("bash", ROOT / "scripts/tree-sha256.sh", fixture)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), expected)

    def test_webrtc_refuses_wrong_bytes_in_cached_and_staged_framework(self):
        dest = self.work / "WebRTC"
        framework = dest / "LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework"
        framework.mkdir(parents=True)
        (framework / "LiveKitWebRTC").write_bytes(b"fixture bytes, not a framework")
        (dest / ".pinned").write_bytes((pin(WEBRTC, "TREE_SHA256") + "\n").encode())
        for args, message in (((dest,), "changed after it was fetched"),
                              (("--verify-framework", framework), "differs from the pinned build"),
                              (("--verify-framework", ROOT / "ThirdParty"), "is outside")):
            with self.subTest(args=args):
                result = run(sys.executable, "-I", WEBRTC, *args, env=self.offline)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)

    def test_sparkle_wrong_bytes_require_refetch(self):
        dest = self.work / "Sparkle"
        (dest / "bin").mkdir(parents=True)
        for name in ("generate_keys", "sign_update"):
            tool = dest / "bin" / name
            tool.write_bytes(b"fixture bytes, not a Sparkle tool")
            tool.chmod(0o755)
        (dest / ".pinned").write_bytes((pin(SPARKLE, "SHA256") + "\n").encode())
        result = self.run_offline_bash(SPARKLE, dest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fixture: network disabled", result.stderr)

    def test_build_checks_vendor_inputs_and_staged_copies(self):
        recipe = (ROOT / "Makefile").read_text()
        for verifier, names, copy in (("Vosk/fetch.sh --verify",
                                       ('"$(VENDOR)/Vosk"', '"$(APP)/Contents/Resources/Vosk"'),
                                       'cp "$(VENDOR)/Vosk/libvosk.dylib"'),
                                      ("WebRTC/fetch.py --verify-framework",
                                       ('"$(VENDOR)/WebRTC/', '"$(APP)/Contents/Frameworks/LiveKitWebRTC.framework"'),
                                       'ditto "$(VENDOR)/WebRTC/')):
            with self.subTest(verifier=verifier):
                source, staged = (recipe.index(f"{verifier} {path}") for path in names)
                self.assertLess(source, recipe.index(copy))
                self.assertLess(recipe.index(copy), staged)
                self.assertLess(staged, recipe.index("scripts/sign-app.sh"))

    def test_vosk_checkout_lookup_is_debug_only_and_never_packaged(self):
        source = (ROOT / "Sources/Remy/WakeWordDetector.swift").read_text(encoding="utf-8")
        directory = source.split("static func directory()", 1)[1].split("private init", 1)[0]
        debug = directory.split("#if DEBUG", 1)[1].split("#else", 1)[0]
        self.assertIn("AppBundleLayout.current != nil ? nil", debug)
        self.assertIn("#filePath", debug)
        self.assertIn("let candidates = [bundled]", directory.split("#else", 1)[1])

    def test_strict_library_validation_requires_hardened_runtime(self):
        result = run("bash", SIGNER, self.work / "unused.app",
                     env=dict(self.offline, SIGN_IDENTITY="-", HARDENED_RUNTIME="0",
                              REMY_STRICT_LIBRARY_VALIDATION="1"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("strict library validation requires HARDENED_RUNTIME=1", result.stderr)

    def test_unapproved_peer_binary_cannot_be_staged(self):
        dest = self.work / "unused"
        fetcher = self.work / "fetch.sh"
        shutil.copy(ROOT / "ThirdParty/Cua/fetch.sh", fetcher)
        (self.work / "pin.json").write_text(json.dumps({"peer_check": {"sha256": None}}))
        result = run("bash", fetcher, dest,
                     env=dict(self.offline, REMY_CUA_PEER_CHECK="1"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("peer-check release pin is not approved", result.stderr)
        self.assertFalse(dest.exists())

    def test_eval_revalidates_both_vendors_in_stock_mode(self):
        recipe = (ROOT / "evals/build-node.sh").read_text(encoding="utf-8").splitlines()
        self.assertIn("export REMY_CUA_PEER_CHECK=0 REMY_STRICT_LIBRARY_VALIDATION=0", recipe)
        self.assertIn("ThirdParty/Cua/fetch.sh build/vendor", recipe)
        self.assertIn("python3 -I ThirdParty/WebRTC/fetch.py build/vendor/WebRTC", recipe)


@unittest.skipUnless(sys.platform == "darwin", "needs macOS clang and codesign")
class RuntimeSigningTests(unittest.TestCase):
    def test_ad_hoc_fixture_has_runtime_and_only_needed_entitlements(self):
        with tempfile.TemporaryDirectory(prefix="remy-signing-fixture-") as work:
            work = Path(work)
            app = work / "RemyFixture.app"
            contents = app / "Contents"
            host = contents / "MacOS/RemyFixture"
            driver = contents / "Resources/cua-driver"
            helper = contents / "Resources/linked-helper"
            library = contents / "Resources/Fixture.dylib"
            codex = contents / "Resources/CodeServer/codex/bin"
            codex_hosts = (codex / "codex", codex / "codex-code-mode-host")
            source = work / "fixture.c"
            source.write_text("int main(void) { return 0; }\n")
            for binary in (host, driver, *codex_hosts):
                binary.parent.mkdir(parents=True, exist_ok=True)
                result = run("xcrun", "clang", "-o", binary, source)
                self.assertEqual(result.returncode, 0, result.stderr)
            source.write_text("int fixture(void) { return 0; }\n")
            result = run("xcrun", "clang", "-dynamiclib", "-install_name", "@rpath/Fixture.dylib",
                         "-o", library, source)
            self.assertEqual(result.returncode, 0, result.stderr)
            source.write_text("int fixture(void); int main(void) { return fixture(); }\n")
            result = run("xcrun", "clang", "-o", helper, source, library)
            self.assertEqual(result.returncode, 0, result.stderr)
            (contents / "Info.plist").write_bytes(plistlib.dumps({
                "CFBundleExecutable": host.name,
                "CFBundleIdentifier": "com.karanvirkang.remy.signingfixture",
                "CFBundlePackageType": "APPL",
            }))
            driver_bytes = driver.read_bytes()
            fixture_signer = work / "scripts/sign-app.sh"
            release = fixture_signer.parent / "release"
            release.mkdir(parents=True)
            shutil.copy(SIGNER, fixture_signer)
            shutil.copy(SIGNER.parent / "release/config.sh", release)
            shutil.copytree(SIGNER.parent / "release/entitlements", release / "entitlements")
            driver_pin = work / "ThirdParty/Cua/pin.json"
            driver_pin.parent.mkdir(parents=True)
            driver_hash = hashlib.sha256(driver_bytes).hexdigest()
            driver_pin.write_text(json.dumps({"sha256": driver_hash, "peer_check": {"sha256": driver_hash}}))
            shutil.copy(ROOT / "ThirdParty/Cua/fetch.sh", driver_pin.parent)

            driver.write_bytes(b"fixture did not match the pin")
            result = run("bash", fixture_signer, app, env=dict(os.environ, SIGN_IDENTITY="-", HARDENED_RUNTIME="1"))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("cua-driver differs from the pinned build", result.stderr)

            for strict in ("0", "1"):
                with self.subTest(strict=strict):
                    driver.write_bytes(driver_bytes)
                    env = dict(os.environ, SIGN_IDENTITY="-", HARDENED_RUNTIME="1",
                               REMY_STRICT_LIBRARY_VALIDATION=strict, REMY_CUA_PEER_CHECK=strict)
                    result = run("bash", fixture_signer, app, env=env)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    info = plistlib.loads((contents / "Info.plist").read_bytes())
                    self.assertEqual(info.get("RemyCuaPeerCheck", False), strict == "1")
                    self.assertEqual(info["RemyCuaDriverSHA256"], hashlib.sha256(driver.read_bytes()).hexdigest())
                    for binary, name in ((host, "remy"), (driver, "cua-driver"), (helper, None),
                                         *((codex_host, "codex") for codex_host in codex_hosts)):
                        result = run("codesign", "-d", "--entitlements", ":-", "--verbose", binary)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertRegex(result.stderr, r"flags=.*\bruntime\b")
                        entitlement_file = SIGNER.parent / f"release/entitlements/{name}.entitlements"
                        expected = plistlib.loads(entitlement_file.read_bytes()) if name else {}
                        if binary == helper or (binary == host and strict == "0"):
                            expected[DLV] = True
                        self.assertEqual(plistlib.loads(result.stdout.encode()), expected)


if __name__ == "__main__":
    unittest.main()
