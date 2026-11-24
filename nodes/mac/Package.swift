// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "RemyMac",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "RemyBuddy", targets: ["RemyBuddy"]),
    ],
    targets: [
        .target(name: "RemyBuddy", path: "Sources/RemyBuddy"),
    ]
)
