// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "EnkaiAuthPlugin",
    platforms: [.iOS(.v15)],
    products: [.library(name: "EnkaiAuthPlugin", targets: ["EnkaiAuthPlugin"])],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        .target(name: "EnkaiAuthPlugin", dependencies: [
            .product(name: "Capacitor", package: "capacitor-swift-pm"),
            .product(name: "Cordova", package: "capacitor-swift-pm")
        ], path: "ios/Sources/EnkaiAuthPlugin")
    ]
)
