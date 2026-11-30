#!/usr/bin/env python3
"""Adds one release to Remy's Sparkle appcast.

    appcast.py add --appcast live.xml --out appcast.xml --build 7 --version 0.1.6 \
        --minimum-system 26.0 --url https://.../Remy-0.1.6.dmg --length 123 \
        --ed-signature '...' --notes release-notes/0.1.6.md [--keep 5] [--previous-build 6]

The live feed may be missing (first release) and may carry sign_update's
signature comments; both are fine, since ElementTree drops comments and the
caller re-signs the result. The new item goes first, an item with the same
build is replaced, a build older than the newest listed is refused, and only
the newest --keep items stay. The archive file names of items dropped by
--keep are printed one per line so the caller can delete them, except one a
kept item still points to. With --previous-build, a live feed whose newest
build isn't exactly that is refused, so a replayed older feed can't drop
newer releases.
"""
import argparse
import email.utils
import os
import sys
import xml.etree.ElementTree as ET

SPARKLE = "http://www.andymatuschak.org/xml-namespaces/sparkle"
ET.register_namespace("sparkle", SPARKLE)


def q(name):
    return "{%s}%s" % (SPARKLE, name)


def load(path):
    if path and os.path.exists(path) and os.path.getsize(path) > 0:
        with open(path, "rb") as handle:
            data = handle.read()
        # The live feed comes over the network: an appcast never declares a
        # DTD, so refuse one rather than expand its entities.
        if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
            raise SystemExit("appcast: %s declares a DTD; refusing to parse it" % path)
        root = ET.fromstring(data)
        channel = root.find("channel")
        if root.tag != "rss" or channel is None:
            raise SystemExit("appcast: %s is not an RSS feed" % path)
        return root, channel
    root = ET.Element("rss", {"version": "2.0"})
    channel = ET.SubElement(root, "channel")
    ET.SubElement(channel, "title").text = "Remy"
    ET.SubElement(channel, "description").text = "Updates for Remy"
    ET.SubElement(channel, "language").text = "en"
    return root, channel


def build_of(item):
    value = item.findtext(q("version"))
    return int(value) if value and value.strip().isdigit() else -1


def archive_of(item):
    enclosure = item.find("enclosure")
    url = enclosure.get("url") if enclosure is not None else None
    return url.rsplit("/", 1)[-1] if url else None


def add(args):
    if not args.build.isdigit():
        raise SystemExit("appcast: build %r isn't a whole number" % args.build)
    with open(args.notes, encoding="utf-8") as handle:
        notes = handle.read().strip()
    if not notes:
        raise SystemExit("appcast: %s is empty" % args.notes)

    root, channel = load(args.appcast)
    listed = max((build_of(item) for item in channel.findall("item")), default=-1)
    if args.previous_build is not None and listed != args.previous_build:
        raise SystemExit("appcast: the live feed's newest build is %d, not %d; refusing to build on it. It may"
                         " have been rolled back: don't override this unless you pulled build %d yourself"
                         % (listed, args.previous_build, args.previous_build))
    items = [item for item in channel.findall("item") if build_of(item) != int(args.build)]
    newest = max((build_of(item) for item in items), default=-1)
    if int(args.build) < newest:
        raise SystemExit("appcast: build %s is older than build %d already listed" % (args.build, newest))
    for item in channel.findall("item"):
        channel.remove(item)

    item = ET.Element("item")
    ET.SubElement(item, "title").text = "Remy %s" % args.version
    ET.SubElement(item, "pubDate").text = email.utils.formatdate(usegmt=True)
    ET.SubElement(item, q("version")).text = args.build
    ET.SubElement(item, q("shortVersionString")).text = args.version
    ET.SubElement(item, q("minimumSystemVersion")).text = args.minimum_system
    ET.SubElement(item, "description", {q("format"): "markdown"}).text = notes
    ET.SubElement(item, "enclosure", {
        "url": args.url,
        "length": str(args.length),
        "type": "application/octet-stream",
        q("edSignature"): args.ed_signature,
    })

    kept = [item] + items
    for listed in kept[: args.keep]:
        channel.append(listed)
    served = {archive_of(listed) for listed in kept[: args.keep]}
    for dropped in kept[args.keep:]:
        archive = archive_of(dropped)
        if archive and archive not in served:
            print(archive)
            served.add(archive)

    ET.indent(root)
    ET.ElementTree(root).write(args.out, encoding="utf-8", xml_declaration=True)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    adding = commands.add_parser("add")
    adding.add_argument("--appcast", help="the live feed; may not exist yet")
    adding.add_argument("--out", required=True)
    adding.add_argument("--build", required=True, help="CFBundleVersion, which Sparkle compares")
    adding.add_argument("--version", required=True, help="CFBundleShortVersionString")
    adding.add_argument("--minimum-system", required=True)
    adding.add_argument("--url", required=True)
    adding.add_argument("--length", required=True, type=int)
    adding.add_argument("--ed-signature", required=True)
    adding.add_argument("--notes", required=True)
    adding.add_argument("--keep", type=int, default=5)
    adding.add_argument("--previous-build", type=int,
                        help="refuse unless the live feed's newest build is exactly this")
    args = parser.parse_args(argv)
    if args.keep < 1:
        parser.error("--keep must be at least 1")
    add(args)


if __name__ == "__main__":
    main(sys.argv[1:])
