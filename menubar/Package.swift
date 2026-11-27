// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "GarminStats",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "GarminStats", targets: ["GarminStats"])],
    targets: [
        // Pure parsing, formatting, API and preference logic, testable without AppKit.
        .target(name: "GarminStatsCore"),
        .executableTarget(name: "GarminStats", dependencies: ["GarminStatsCore"]),
        .testTarget(name: "GarminStatsCoreTests", dependencies: ["GarminStatsCore"]),
    ]
)
