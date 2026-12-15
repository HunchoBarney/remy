import json
import mmap
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    if sys.platform != "darwin" or len(sys.argv) != 1:
        sys.exit("Use on macOS with a freshly built debug Remy, reading NDJSON on stdin.")
    app = (Path(__file__).resolve().parents[1] / ".build/debug/Remy").resolve(strict=True)
    with app.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        if any(data.find(marker) < 0 for marker in [b"remy-desktop-replay-v1", b"--desktop-replay"]):
            sys.exit("Refusing to start a build without the replay entry point.")
    with tempfile.TemporaryDirectory(prefix="remy-desktop-") as directory:
        root = str(Path(directory).resolve())
        profile = (
            "(version 1) (allow default) (deny network*) (deny file-write*) "
            f"(allow file-write* (subpath {json.dumps(root)}))"
        )
        environment = {
            "PATH": os.defpath, "HOME": root, "CFFIXED_USER_HOME": root, "TMPDIR": root,
            "JARVIS_LIVE_MIC": "0", "LANG": "en_US.UTF-8",
        }
        return subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", profile, str(app), "--desktop-replay"],
            cwd=root, env=environment, check=False,
        ).returncode


if __name__ == "__main__":
    sys.exit(main())
