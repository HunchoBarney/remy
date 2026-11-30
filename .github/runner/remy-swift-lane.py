import os
import signal
import socket
import subprocess
import sys
from pathlib import Path

SOCKET = "/Users/Shared/remy-ci-lane/lane.sock"
HOLDER = str(Path.home() / ".capy/work/lane/lane.sh")
BUILD = "/usr/local/libexec/remy-swift-ci-build"


def stop(signum, _frame):
    raise SystemExit(128 + signum)


def serve():
    if os.geteuid() == 0 or not os.access(HOLDER, os.X_OK):
        raise SystemExit(f"Run as the Mac owner with the existing lane installed: {HOLDER}")
    if Path(SOCKET).exists():
        raise SystemExit("Lane socket already exists; check the broker before removing it.")
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(SOCKET)
        try:
            os.chmod(SOCKET, 0o660)
            server.listen(1)
            while True:
                conn, _ = server.accept()
                with conn:
                    run_one(conn)
        finally:
            Path(SOCKET).unlink(missing_ok=True)


def run_one(conn):
    env = dict(os.environ, LANE_NO_MIRROR="1", JARVIS_LANE_TIMEOUT="3600")
    process = subprocess.Popen(
        [HOLDER, "/usr/bin/sudo", "-n", "-H", "-u", "remyci", "--", BUILD],
        env=env, start_new_session=True,
    )
    try:
        conn.settimeout(1)
        while process.poll() is None:
            try:
                if not conn.recv(1):
                    return
            except socket.timeout:
                pass
        conn.sendall(f"{process.returncode}\n".encode("ascii"))
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            process.wait()


def request():
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(6450)
        client.connect(SOCKET)
        print("Waiting for the owner's shared Swift lane; build output is under ~/ci-swift.log (runner account).", flush=True)
        with client.makefile("rb") as incoming:
            result = incoming.readline(16)
        if not result:
            raise SystemExit("The lane broker closed before the build completed.")
        code = int(result)
        if code:
            log = Path.home() / "ci-swift.log"
            if log.is_file():
                print(log.read_text(errors="replace")[-12000:])
            raise SystemExit(code if 0 < code < 256 else 1)
        print("Swift build and tests passed under the shared lane.")


if __name__ == "__main__":
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, stop)
    {"serve": serve, "request": request}[sys.argv[1]]()
