#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/Sources/Remy" "$scratch/Tests/RemyTests"
cp Sources/Remy/NotesStore.swift "$scratch/Sources/Remy/"
cp Tests/RemyTests/NotesStoreTests.swift "$scratch/Tests/RemyTests/"
cat > "$scratch/Package.swift" <<'SWIFT'
// swift-tools-version: 6.2
import PackageDescription
let package = Package(
    name: "NotesStoreTests",
    platforms: [.macOS(.v26)],
    targets: [
        .target(name: "Remy"),
        .testTarget(name: "RemyTests", dependencies: ["Remy"]),
    ]
)
SWIFT
swift test --package-path "$scratch"
