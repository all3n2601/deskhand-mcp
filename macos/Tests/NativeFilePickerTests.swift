import Foundation
import Testing
@testable import deskhand

@Test func nativePickerRequiresFileBrowserEvidence() {
    #expect(!NativePickerRules.isOpenPanel(.init(role: "AXDialog", identifier: "", buttonLabels: ["Open", "Cancel"], hasFileBrowser: false)))
    #expect(NativePickerRules.isOpenPanel(.init(role: "AXSheet", identifier: "NSOpenPanel", buttonLabels: ["Open", "Cancel"], hasFileBrowser: false)))
    #expect(NativePickerRules.isOpenPanel(.init(role: "AXWindow", identifier: "", buttonLabels: ["Choose", "Cancel"], hasFileBrowser: true)))
    #expect(!NativePickerRules.isOpenPanel(.init(role: "AXSheet", identifier: "NSOpenPanel", buttonLabels: ["Save", "Cancel", "Open"], hasFileBrowser: true)))
}

@Test func nativePickerAmbiguityAndForegroundAreExplicit() {
    #expect(NativePickerRules.selectionError(candidateCount: 0)?.hasPrefix("not_found") == true)
    #expect(NativePickerRules.selectionError(candidateCount: 2)?.hasPrefix("ambiguous_picker") == true)
    #expect(NativePickerRules.selectionError(candidateCount: 1) == nil)
    #expect(!NativePickerRules.canUseKeyboard(backgroundOnly: true, appActive: true, windowFocused: true))
    #expect(!NativePickerRules.canUseKeyboard(backgroundOnly: false, appActive: false, windowFocused: true))
    #expect(!NativePickerRules.canUseKeyboard(backgroundOnly: false, appActive: true, windowFocused: false))
    #expect(NativePickerRules.canUseKeyboard(backgroundOnly: false, appActive: true, windowFocused: true))
}

@Test func nativePickerFileValidationAndExactSelection() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("resume.pdf")
    try Data("fixture".utf8).write(to: file)
    #expect(try NativePickerRules.validatedFile(file.path).get() == file.resolvingSymlinksInPath())
    if case .success = NativePickerRules.validatedFile("relative.pdf") { Issue.record("relative path accepted") }
    if case .success = NativePickerRules.validatedFile(dir.path) { Issue.record("directory accepted") }
    if case .success = NativePickerRules.validatedFile(file.path + "-missing") { Issue.record("missing file accepted") }
    #expect(NativePickerRules.fileURLMatches(file.absoluteString, expected: file))
    #expect(!NativePickerRules.fileURLMatches(dir.appendingPathComponent("other.pdf").absoluteString, expected: file))
    #expect(!NativePickerRules.fileURLMatches("https://example.com/resume.pdf", expected: file))
}

@Test func nativePickerClosureDoesNotConfuseUnknownWithDisappearance() {
    #expect(NativePickerRules.closurePresence(treeComplete: true, originalFound: false, originalInvalid: true, identityValid: true) == .confirmedAbsent)
    // AX read failure, classification loss while element remains valid, expired
    // lease/owner drift, and a still-linked panel all fail to establish closure.
    #expect(NativePickerRules.closurePresence(treeComplete: false, originalFound: false, originalInvalid: true, identityValid: true) == .unknown)
    #expect(NativePickerRules.closurePresence(treeComplete: true, originalFound: false, originalInvalid: false, identityValid: true) == .unknown)
    #expect(NativePickerRules.closurePresence(treeComplete: true, originalFound: false, originalInvalid: true, identityValid: false) == .unknown)
    #expect(NativePickerRules.closurePresence(treeComplete: true, originalFound: true, originalInvalid: false, identityValid: true) == .present)
}

@Test func nativePickerOptionalArgumentsAreValidatedBeforeAction() throws {
    #expect(try NativePickerRules.validatedWindow(nil).get() == nil)
    #expect(try NativePickerRules.validatedWindow(0).get() == 0)
    #expect(try NativePickerRules.validatedWindow(2).get() == 2)
    for raw: Any in [-1, 1.5, "2", true, Double.nan, Double.infinity] {
        if case .success = NativePickerRules.validatedWindow(raw) { Issue.record("invalid window accepted: \(raw)") }
    }
    #expect(try NativePickerRules.validatedTimeout(nil).get() == 5)
    #expect(try NativePickerRules.validatedTimeout(1).get() == 1)
    #expect(try NativePickerRules.validatedTimeout(15).get() == 15)
    for raw: Any in [0, -1, 16, "5", true, Double.nan, Double.infinity] {
        if case .success = NativePickerRules.validatedTimeout(raw) { Issue.record("invalid timeout accepted: \(raw)") }
    }
    #expect(toolFilePickerState(["window": -1]).hasPrefix("error: invalid_arguments:"))
    #expect(toolFilePickerChoose(["timeout_seconds": "5"]).hasPrefix("error: invalid_arguments:"))
}
