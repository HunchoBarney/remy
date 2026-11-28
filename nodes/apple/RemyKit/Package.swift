// swift-tools-version: 6.2
import PackageDescription

// What the Apple nodes share: the node protocol, sign-in and the GPT-Live
// session. The iPhone app uses it today; the Mac keeps its own copies until
// it moves over.
let package = Package(
    name: "RemyKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "RemyKit", targets: ["RemyKit"])],
    targets: [
        .target(name: "RemyKit", swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(name: "RemyKitTests", dependencies: ["RemyKit"], swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
