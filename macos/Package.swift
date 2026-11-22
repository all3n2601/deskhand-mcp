// swift-tools-version:5.9
import PackageDescription

// Desktop control MCP server. macOS only: it talks to the Accessibility API,
// which has no counterpart on other platforms, so the build is gated on darwin
// by the desktop artifact script rather than by a runtime check here.
let package = Package(
  name: "deskhand",
  // macOS 14 for SCScreenshotManager, which replaces the deprecated
  // CGWindowListCreateImage path for window capture.
  platforms: [.macOS(.v14)],
  targets: [
    // Private CoreGraphics API for the invisible display that background
    // control parks minimized and hidden windows on. Objective-C, so ARC
    // handles the private classes' init family.
    .target(
      name: "VirtualDisplay",
      path: "VirtualDisplay",
    ),
    .executableTarget(
      name: "deskhand",
      dependencies: ["VirtualDisplay"],
      path: "Sources",
    ),
    // Pure rules of the deep tools (DeepLogic.swift); no app or permission needed.
    .testTarget(
      name: "DeepLogicTests",
      dependencies: ["deskhand"],
      path: "Tests",
    ),
  ],
)
