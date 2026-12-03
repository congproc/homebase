// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "HomebaseApple",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "HomebaseCore", targets: ["HomebaseCore"]),
        .library(name: "HomebaseApp", targets: ["HomebaseApp"]),
    ],
    targets: [
        .target(
            name: "HomebaseCore",
            path: "Sources/HomebaseCore"
        ),
        .target(
            name: "HomebaseApp",
            dependencies: ["HomebaseCore"],
            path: "Sources/HomebaseApp"
        ),
        .testTarget(
            name: "HomebaseCoreTests",
            dependencies: ["HomebaseCore"],
            path: "Tests/HomebaseCoreTests"
        ),
    ]
)
