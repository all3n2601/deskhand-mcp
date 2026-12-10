import Testing

@testable import deskhand

private func changePayload(removed: [Int] = [31, 32, 40], added: [[String: Any]]? = nil,
                           changed: [[String: Any]]? = nil, unlisted: Int = 0) -> [String: Any] {
    [
        "title": "Apply", "url": "https://x.test/a", "scope": "page", "mode": "changes",
        "added": added ?? [
            ["i": 50, "tag": "button", "label": "Next", "inView": true],
            ["i": 12, "tag": "input[file]", "label": "Resume", "inView": false, "back": true,
             "fileInput": true, "multiple": true],
        ],
        "changed": changed ?? [["i": 7, "tag": "input[text]", "label": "Ada", "inView": true]],
        "removed": removed, "unchanged": 90, "unlisted": unlisted, "total": 95, "frames": 0,
    ]
}

@Test func changePayloadRendersHeaderRowsBackAndGoneLines() {
    let text = describeSnapshot(changePayload())
    let expected = [
        "Apply  [https://x.test/a]",
        "changes since your last snapshot of this page (scope: page; 2 added, 1 changed, 3 removed, 90 unchanged)",
        "  + [50] button \"Next\"",
        "  + [12] input[file] \"Resume\" (multiple)  (scrolled out of view) (back)",
        "  ~ [7] input[text] \"Ada\"",
        "  − gone: [31], [32], [40]",
    ].joined(separator: "\n")
    #expect(text == expected)
}

@Test func manyRemovedNumbersAreCappedAtForty() {
    let text = describeSnapshot(changePayload(removed: Array(1...45), added: [], changed: []))
    let list = (1...40).map { "[\($0)]" }.joined(separator: ", ")
    #expect(text.contains("  − gone: \(list), and 5 more"))
    #expect(!text.contains("[41]"))
}

@Test func emptyChangeListSaysNothingChanged() {
    let text = describeSnapshot(changePayload(removed: [], added: [], changed: []))
    #expect(text.hasSuffix("no changes since your last snapshot of this page (95 elements)"))
    #expect(!text.contains("changes since your last snapshot of this page (scope"))
}

@Test func unlistedElementsGetAPagingLine() {
    let text = describeSnapshot(changePayload(unlisted: 12))
    #expect(text.hasSuffix("  12 more elements you have not listed yet — page through them with browser_snapshot offset and limit"))
}

@Test func fullSnapshotWithReasonShowsFullSnapshotLine() {
    let payload: [String: Any] = [
        "title": "T", "url": "u", "scope": "page", "total": 1, "offset": 0, "limit": 250,
        "elements": [["i": 1, "tag": "a", "label": "Home", "inView": true]],
        "fullReason": "most of the page changed",
    ]
    let lines = describeSnapshot(payload).split(separator: "\n").map(String.init)
    #expect(lines[0] == "T  [u]")
    #expect(lines[1] == "full snapshot: most of the page changed")
    #expect(lines.contains("  [1] a \"Home\""))
}

@Test func changesOnlyAndExpectLabelAreForwarded() {
    let params = withReturnState(["tabId": 1], ["return_state": true, "changes_only": true])
    #expect(params["changesOnly"] as? Bool == true)
    #expect(withReturnState(["tabId": 1], [:])["changesOnly"] == nil)
    #expect(withExpectLabel(["tabId": 1], ["expect_label": "Next"])["expectLabel"] as? String == "Next")
    #expect(withExpectLabel(["tabId": 1], [:])["expectLabel"] == nil)
}
