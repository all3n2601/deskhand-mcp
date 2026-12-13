import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

let maxSteps = 20

/// Check a `run_steps` list before anything runs, so a typo in step 4 cannot
/// leave steps 1–3 done and the rest not. Returns each step's tool and the
/// arguments it will get: `return_state` belongs to the batch, so it is taken
/// off every step and handed to the last one. Same rules and wording as the
/// Rust server's `plan_steps`.
func planSteps(_ args: [String: Any]) -> Result<[(String, [String: Any])], StepPlanError> {
    guard let steps = args["steps"] as? [Any] else {
        return .failure(StepPlanError("steps must be a list of {\"tool\": name, \"args\": {...}}"))
    }
    if steps.isEmpty { return .failure(StepPlanError("steps is empty — give at least one step")) }
    if steps.count > maxSteps {
        return .failure(StepPlanError("\(steps.count) steps is more than the \(maxSteps) one call may run — split them"))
    }
    let known = Set(advertisedToolDefs().compactMap { $0["name"] as? String })
    var plan: [(String, [String: Any])] = []
    for (index, raw) in steps.enumerated() {
        let number = index + 1
        guard let step = raw as? [String: Any], let tool = step["tool"] as? String else {
            return .failure(StepPlanError("step \(number) has no tool — each step is {\"tool\": name, \"args\": {...}}"))
        }
        if tool == "run_steps" { return .failure(StepPlanError("step \(number): run_steps cannot contain run_steps")) }
        guard known.contains(tool) else { return .failure(StepPlanError("step \(number): unknown tool '\(tool)'")) }
        var stepArgs: [String: Any] = [:]
        if let raw = step["args"], !(raw is NSNull) {
            guard let map = raw as? [String: Any] else {
                return .failure(StepPlanError("step \(number) (\(tool)): args must be an object"))
            }
            stepArgs = map
        }
        stepArgs["return_state"] = nil
        stepArgs["state_query"] = nil
        plan.append((tool, stepArgs))
    }
    if (args["return_state"] as? Bool) == true, var last = plan.popLast() {
        last.1["return_state"] = true
        if let query = args["state_query"] as? String { last.1["state_query"] = query }
        plan.append(last)
    }
    return .success(plan)
}

struct StepPlanError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

/// Run each step through `callTool`, so a step gets exactly the checks a
/// direct call would, and stop at the first one that fails. Every step's
/// output is kept, labelled with its number: its first text leads, and its
/// images and any further text follow.
func runSteps(_ args: [String: Any], isCancelled: @escaping () -> Bool = { false }) -> [String: Any] {
    let plan: [(String, [String: Any])]
    switch planSteps(args) {
    case .success(let steps): plan = steps
    case .failure(let error): return textResult("error: \(error.message); nothing was run", isError: true)
    }
    var content: [[String: Any]] = []
    var failed: (number: Int, tool: String)?
    for (index, (tool, stepArgs)) in plan.enumerated() {
        let number = index + 1
        if isCancelled() {
            failed = (number, tool)
            content.append(["type": "text", "text": "\(number). \(tool): error: cancelled: run_steps was cancelled"])
            break
        }
        let result = callTool(tool, stepArgs, isCancelled: isCancelled)
        var items = result["content"] as? [[String: Any]] ?? []
        var text = "done"
        if let at = items.firstIndex(where: { ($0["type"] as? String) == "text" }) {
            text = items.remove(at: at)["text"] as? String ?? text
        }
        content.append(["type": "text", "text": "\(number). \(tool): \(text)"])
        content.append(contentsOf: items)
        if (result["isError"] as? Bool) == true {
            failed = (number, tool)
            break
        }
    }
    let total = plan.count
    let summary: String
    switch failed {
    case nil: summary = "ran all \(total) step\(total == 1 ? "" : "s")"
    case let (number, tool)? where number == total: summary = "step \(number) of \(total) (\(tool)) failed"
    case let (number, tool)? where number + 1 == total:
        summary = "stopped at step \(number) of \(total): \(tool) failed, so step \(total) did not run"
    case let (number, tool)?:
        summary = "stopped at step \(number) of \(total): \(tool) failed, so steps \(number + 1)–\(total) did not run"
    }
    content.insert(["type": "text", "text": summary], at: 0)
    return ["content": content, "isError": failed != nil]
}


private let windowUseIndicatorTools: Set<String> = [
    "open_app", "open_resource", "get_app_state", "observe_app", "screenshot",
    "click", "right_click", "drag", "hover", "scroll", "type_text", "edit_text",
    "set_value", "select_text", "read_text", "press_key", "wait_for_state", "list_windows",
    "manage_window", "get_media_state", "media_control", "menu_action",
]

/// Refresh the visible ownership outline before and after a tool. The second
/// pass catches newly opened and moved windows. Missing/blocked apps simply do
/// not get a courtesy overlay; they still receive their normal tool error.
func showWindowUseIndicator(for name: String, args: [String: Any]) {
    guard useIndicatorEnabled, windowUseIndicatorTools.contains(name) else { return }
    let resolved: NSRunningApplication?
    if let query = args["app"] as? String {
        resolved = resolveApp(query)?.app
    } else if let pid = Registry.targetPid {
        resolved = NSRunningApplication(processIdentifier: pid)
    } else {
        resolved = nil
    }
    guard let app = resolved,
          PolicyStore.checkApp(app) == nil,
          app.processIdentifier != getpid(),
          app.bundleIdentifier != Identity.current.agentCursorBundleId,
          let target = windowTarget(forPid: app.processIdentifier)
    else { return }
    let appName = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines)
    let label = appName.map { "Deskhand is using \($0)" } ?? "Deskhand is using this app"
    AgentCursor.shared.highlight(frame: target.frame, label: label, windowID: target.wid)
}
