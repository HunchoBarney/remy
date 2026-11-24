// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "RemyMac",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "RemyBuddy", targets: ["RemyBuddy"]),
    ],
    dependencies: [
        .package(url: "https://github.com/Jakubantalik/Libraries.dev", revision: "14ae9d2dad18fcee251f4b06333b492a2a41d2ed"),
    ],
    targets: [
        .target(name: "RemyBuddy", dependencies: [
            .product(name: "ThinkingOrbsKit", package: "Libraries.dev"),
            .product(name: "BorderBeamKit", package: "Libraries.dev"),
        ], path: "Sources/RemyBuddy"),
    ]
)
