import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - JSON-RPC over stdio

private let jsonRPCWriteLock = NSLock()

func send(_ payload: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    data.append(0x0A)
    jsonRPCWriteLock.lock()
    FileHandle.standardOutput.write(data)
    jsonRPCWriteLock.unlock()
}

func respond(id: Any, result: [String: Any]) {
    send(["jsonrpc": "2.0", "id": id, "result": result])
}

func respondError(id: Any, code: Int, message: String, data: [String: Any]? = nil) {
    var error: [String: Any] = ["code": code, "message": message]
    if let data { error["data"] = data }
    send(["jsonrpc": "2.0", "id": id, "error": error])
}

func textResult(
    _ s: String,
    isError: Bool = false,
    operation: String? = nil,
    sessionID: String? = nil,
    outcome: String? = nil,
    windowReady: Bool? = nil,
    stateVersion: Int? = nil
) -> [String: Any] {
    var structured: [String: Any]
    if isError, let failure = takePublishedFailure(matching: s) {
        structured = structuredResult(failure)
    } else {
        if !isError { clearPublishedFailure() }
        structured = structuredResult(s, isError: isError)
    }
    if isError {
        if let operation { structured["operation"] = operation }
        if let sessionID { structured["session_id"] = sessionID }
    }
    if let outcome { structured["outcome"] = outcome }
    if let windowReady { structured["window_ready"] = windowReady }
    if let stateVersion { structured["state_version"] = stateVersion }
    return ["content": [["type": "text", "text": s]], "isError": isError, "structuredContent": structured]
}

// `--profile` may appear anywhere; it is consumed first so every mode below
// (server, native host, history recorder, overlay) runs under one identity.
