// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "RemyMac",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "RemyBuddy", targets: ["RemyBuddy"]),
    ],
    dependencies: [
        .package(path: "RemyCode"),
        // Auto-update (Sources/Remy/Updates.swift, RELEASE.md). The release
        // tools in scripts/release/fetch-sparkle-tools.sh pin the same version.
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1"),
        .package(url: "https://github.com/apple/swift-certificates", exact: "1.21.2"),
        // First run's guide beside System Settings (Sources/Remy/Onboarding.swift, PermissionGuide). MIT.
        .package(url: "https://github.com/jaywcjlove/PermissionFlow", exact: "2.11.4"),
        // Reads a message Messages stored only as an archived attributed string (MessagesReadback). MIT.
        .package(url: "https://github.com/mattt/Madrid", exact: "0.6.0"),
        // Code's Claude Code terminal: the person's own CLI in a PTY (Sources/Remy/ClaudeTerminal.swift). MIT.
        .package(url: "https://github.com/migueldeicaza/SwiftTerm", exact: "1.21.0"),
    ],
    targets: [
        .target(name: "RemyBuddy", path: "Sources/RemyBuddy"),
        // The Mac app. Live's WebRTC transport links LiveKit's build of
        // libwebrtc, which ThirdParty/WebRTC/fetch.py puts in build/vendor
        // (make vendor).
        .executableTarget(
            name: "Remy",
            dependencies: [
                .product(name: "RemyCode", package: "RemyCode"),
                "RemyBuddy", "LiveKitWebRTC", .product(name: "Sparkle", package: "Sparkle"),
                .product(name: "X509", package: "swift-certificates"),
                .product(name: "PermissionFlow", package: "PermissionFlow"),
                .product(name: "TypedStream", package: "Madrid"),
                .product(name: "SwiftTerm", package: "SwiftTerm"),
            ],
            path: "Sources/Remy",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .binaryTarget(name: "LiveKitWebRTC", path: "build/vendor/WebRTC/LiveKitWebRTC.xcframework"),
        .testTarget(name: "RemyTests", dependencies: ["Remy", "RemyBuddy", .product(name: "RemyCode", package: "RemyCode")], path: "Tests/RemyTests", resources: [.copy("Fixtures")]),
    ]
)
