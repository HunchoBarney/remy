// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "code-bridge",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../../../nodes/mac/RemyCode")],
    targets: [.executableTarget(name: "code-bridge", dependencies: ["RemyCode"])]
)
