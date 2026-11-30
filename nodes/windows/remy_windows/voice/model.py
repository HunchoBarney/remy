"""The wake word's Vosk model, pinned like every other binary Remy ships.

It is the Mac's model (nodes/mac/ThirdParty/Vosk): vosk-model-small-en-us-0.15,
Apache-2.0. `python -m remy_windows voice-fetch` downloads the zip, checks its SHA-256 and
unpacks it. Every load checks each unpacked file against `vosk-model.sha256`
beside this file, so a model that changed on disk never loads.
"""

from __future__ import annotations

import hashlib
import io
import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from .. import build_info

MODEL_NAME = "vosk-model-small-en-us-0.15"
MODEL_URL = f"https://alphacephei.com/vosk/models/{MODEL_NAME}.zip"
MODEL_SHA256 = "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"
MANIFEST = Path(__file__).with_name("vosk-model.sha256")


class ModelError(Exception):
    pass


def model_dir() -> Path:
    if override := os.environ.get("REMY_VOSK_MODEL"):
        return Path(override)
    if build_info.CHANNEL != "source":
        return Path(__file__).resolve().parents[2] / "vosk" / MODEL_NAME
    return Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Remy" / "vosk" / MODEL_NAME


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def manifest() -> dict[str, str]:
    """relative path -> SHA-256, from vosk-model.sha256."""
    entries = {}
    for line in MANIFEST.read_text(encoding="utf-8").splitlines():
        if line.strip():
            digest, name = line.split(None, 1)
            entries[name.strip()] = digest
    return entries


def verify(directory: Path | None = None) -> Path:
    """The model directory, after every pinned file matched; raises ModelError otherwise."""
    directory = directory or model_dir()
    if not (directory / "am" / "final.mdl").is_file():
        raise ModelError("The wake-word model isn't installed.")
    try:
        for name, digest in manifest().items():
            path = directory / name
            if not path.is_file() or _sha256(path) != digest:
                raise ModelError(f"The wake-word model file {name} doesn't match its pin.")
    except (OSError, ValueError) as error:
        raise ModelError("The pinned wake-word model couldn't be checked.") from error
    return directory


def fetch(directory: Path | None = None, download=None) -> Path:
    """Downloads, checks and unpacks the model; a no-op when the pinned model is already there."""
    directory = directory or model_dir()
    try:
        return verify(directory)
    except ModelError:
        pass
    data = (download or _download)(MODEL_URL)
    if hashlib.sha256(data).hexdigest() != MODEL_SHA256:
        raise ModelError("The downloaded wake-word model doesn't match its SHA-256 pin.")
    directory.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory.parent) as work:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for member in archive.namelist():
                target = (Path(work) / member).resolve()
                if not target.is_relative_to(Path(work).resolve()):
                    raise ModelError("The wake-word model archive has a path outside its folder.")
            archive.extractall(work)
        shutil.rmtree(directory, ignore_errors=True)
        shutil.move(str(Path(work) / MODEL_NAME), directory)
    return verify(directory)


def _download(url: str) -> bytes:
    from ..token import USER_AGENT, tls_context

    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, context=tls_context(), timeout=120) as response:
        return response.read()


def write_manifest(directory: Path) -> None:
    """Maintainers only: pins every file of a model that already matched MODEL_SHA256."""
    lines = [f"{_sha256(p)}  {p.relative_to(directory).as_posix()}"
             for p in sorted(directory.rglob("*")) if p.is_file()]
    MANIFEST.write_text("\n".join(lines) + "\n", encoding="utf-8")
