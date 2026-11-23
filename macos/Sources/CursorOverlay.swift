import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Agent cursor overlay
//
// The drawing lives in the DeskhandAgentCursor.app child (see AgentCursor.swift).
// This facade keeps the older call sites (`CursorOverlay.shared.press`) pointed
// at the bundle that actually puts a window up.

final class CursorOverlay {
    static let shared = CursorOverlay()

    /// Move the agent cursor to a Quartz screen point.
    func show(at point: CGPoint) { AgentCursor.shared.show(at: point) }

    /// Move the agent pointer.
    func press(at point: CGPoint) { AgentCursor.shared.press(at: point) }

    /// Non-blocking hop for mid-drag visuals.
    func glide(at point: CGPoint) { AgentCursor.shared.glide(at: point) }
}

/// The most steps one `run_steps` call may hold.
