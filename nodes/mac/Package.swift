// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "RemyMac",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "RemyBuddy", targets: ["RemyBuddy"]),
    ],
    dependencies: [
        // Auto-update (Sources/Remy/Updates.swift, RELEASE.md). The release
        // tools in scripts/release/fetch-sparkle-tools.sh pin the same version.
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1"),
        .package(url: "https://github.com/apple/swift-certificates", exact: "1.21.2"),
    ],
    targets: [
        .target(name: "RemyBuddy", path: "Sources/RemyBuddy"),
        // The Mac app. Live's WebRTC transport links LiveKit's build of
        // libwebrtc, which ThirdParty/WebRTC/fetch.py puts in build/vendor
        // (make vendor).
        .executableTarget(
            name: "Remy",
            dependencies: [
                "RemyBuddy", "LiveKitWebRTC", .product(name: "Sparkle", package: "Sparkle"),
                .product(name: "X509", package: "swift-certificates"),
            ],
            path: "Sources/Remy",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .binaryTarget(name: "LiveKitWebRTC", path: "build/vendor/WebRTC/LiveKitWebRTC.xcframework"),
        .testTarget(name: "RemyTests", dependencies: ["Remy"], path: "Tests/RemyTests", resources: [.copy("Fixtures")]),
    ]
)
