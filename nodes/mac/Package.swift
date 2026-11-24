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
        // The Mac app. Live's WebRTC transport links LiveKit's build of
        // libwebrtc, which ThirdParty/WebRTC/fetch.py puts in build/vendor
        // (make vendor).
        .executableTarget(
            name: "Remy",
            dependencies: ["RemyBuddy", "LiveKitWebRTC"],
            path: "Sources/Remy",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .binaryTarget(name: "LiveKitWebRTC", path: "build/vendor/WebRTC/LiveKitWebRTC.xcframework"),
    ]
)
