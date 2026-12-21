// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "RemyCode",
    platforms: [.macOS(.v14)],
    products: [.library(name: "RemyCode", targets: ["RemyCode"])],
    targets: [
        .target(name: "RemyCode"),
        .testTarget(name: "RemyCodeTests", dependencies: ["RemyCode"]),
    ]
)
