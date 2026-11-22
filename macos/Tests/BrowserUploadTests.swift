import Foundation
import Testing

@testable import deskhand

@Test func uploadValidationRejectsMissingArguments() {
    if case .success = BrowserUpload.validatedPaths(tabId: nil, index: 1, paths: ["/tmp/a"]) {
        Issue.record("expected failure for missing tab_id")
    }
    if case .success = BrowserUpload.validatedPaths(tabId: 1, index: nil, paths: ["/tmp/a"]) {
        Issue.record("expected failure for missing index")
    }
    if case .success = BrowserUpload.validatedPaths(tabId: 1, index: 1, paths: []) {
        Issue.record("expected failure for empty paths")
    }
}

@Test func uploadValidationAcceptsReadableFile() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("resume.pdf")
    try Data("%PDF".utf8).write(to: file)
    let got = try BrowserUpload.validatedPaths(tabId: 1, index: 2, paths: [file.path]).get()
    #expect(got.count == 1)
    #expect(got[0].hasSuffix("resume.pdf"))
}

@Test func uploadValidationRejectsDirectoriesMissingRelativeAndSpecialFiles() {
    for path in ["resume.pdf", "/no/such/deskhand-upload.pdf", FileManager.default.temporaryDirectory.path, "/dev/null"] {
        if case .success = BrowserUpload.validatedPaths(tabId: 1, index: 2, paths: [path]) {
            Issue.record("expected invalid upload path to be rejected")
        }
    }
}

@Test func uploadValidationPreservesFilenameWhitespace() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("resume.pdf ")
    try Data("test".utf8).write(to: file)
    let result = try BrowserUpload.validatedPaths(tabId: 1, index: 2, paths: [file.path]).get()
    #expect(result == [file.path])
}

@Test func uploadValidationResolvesSymlinkToRegularFile() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("resume.pdf")
    let link = dir.appendingPathComponent("current.pdf")
    try Data("fixture".utf8).write(to: file)
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
    let result = try BrowserUpload.validatedPaths(tabId: 1, index: 2, paths: [link.path]).get()
    #expect(result == [file.resolvingSymlinksInPath().path])
}
