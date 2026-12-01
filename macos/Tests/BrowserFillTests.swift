import Testing

@testable import deskhand

@Test func fillValidationRejectsDuplicateIndicesAndBadValues() {
    let duplicate: [Any] = [
        ["index": 1, "value": "A"],
        ["index": 1, "value": "B"],
    ]
    if case .success = BrowserFill.validated(tabId: 4, snapshotId: "snap", entries: duplicate) {
        Issue.record("duplicate indices must be rejected before a fill")
    }
    if case .success = BrowserFill.validated(tabId: nil, snapshotId: "snap", entries: [["index": 0, "value": "A"]]) {
        Issue.record("missing tab id must be rejected")
    }
    if case .success = BrowserFill.validated(tabId: 4, snapshotId: "  ", entries: [["index": 0, "value": "A"]]) {
        Issue.record("blank snapshot id must be rejected")
    }
    if case .success = BrowserFill.validated(tabId: 4, snapshotId: "snap", entries: [["index": 0, "value": 12]]) {
        Issue.record("numeric values are not a fill value")
    }
}

@Test func formSnapshotLineNotesWhetherAComboboxIsEditable() {
    let selectOnly = describeFormField(["index": 2, "name": "School", "type": "combobox", "value": "State", "editable": false])
    let editable = describeFormField(["index": 3, "name": "Country", "type": "combobox", "value": "", "editable": true])
    #expect(selectOnly.contains("not editable"), "\(selectOnly)")
    #expect(editable.contains(" editable"), "\(editable)")
}

@Test func uploadTakenNamesTheFilesAndSaysTheUploadLikelyStarted() {
    let emptied = describeUpload([
        "status": "selected", "selectedCount": 1, "inputCleared": true,
        "files": [["name": "resume.pdf", "size": 1200]],
    ], tabId: 8)
    #expect(emptied.contains("resume.pdf"), "\(emptied)")
    #expect(emptied.contains("emptied the input"), "\(emptied)")
    #expect(emptied.contains("upload has most likely started"), "\(emptied)")
    #expect(!emptied.contains("received nothing"), "\(emptied)")
    let replaced = describeUpload([
        "status": "selected", "selectedCount": 1, "inputCleared": true, "inputReplaced": true,
        "files": [["name": "resume.pdf", "size": 1200]],
    ], tabId: 8)
    #expect(replaced.contains("replaced the input"), "\(replaced)")
    let selected = describeUpload([
        "status": "selected", "selectedCount": 1,
        "files": [["name": "resume.pdf", "size": 1200]],
    ], tabId: 8)
    #expect(selected.contains("website upload completion is not verified"), "\(selected)")
    #expect(!selected.contains("most likely started"), "\(selected)")
}

@Test func formSnapshotLineShowsTheFormatADateFieldTakes() {
    let line = describeFormField(["index": 4, "name": "Start date", "type": "date", "value": "", "format": "YYYY-MM-DD"])
    #expect(line.contains("format=YYYY-MM-DD"), "\(line)")
}

@Test func fillValidationKeepsBooleanAndMultipleValues() throws {
    let entries: [Any] = [
        ["index": 0, "value": "Ada"],
        ["index": 2, "value": true],
        ["index": 3, "value": ["py", "js"]],
    ]
    let validated = try BrowserFill.validated(tabId: 4, snapshotId: "snap", entries: entries).get()
    #expect(validated.0 == 4)
    #expect(validated.1 == "snap")
    #expect(validated.2.count == 3)
    #expect(validated.2[1]["value"] as? Bool == true)
}

@Test func formFillTextKeepsPartialStatusAndOmitsSecrets() {
    let snapshot = describeFormSnapshot([
        "title": "Apply",
        "url": "https://jobs.example/form",
        "snapshotId": "snap-1",
        "frames": 1,
        "fields": [
            ["index": 0, "name": "Full name", "type": "text", "value": "Wrong Person", "required": true, "invalid": true, "validation": "Enter a valid email address"],
            ["index": 1, "name": "Password", "type": "password", "secret": true, "value": "s3cret-value", "unsupported": "secure field"],
        ],
    ])
    #expect(snapshot.contains("snapshot_id: snap-1"))
    #expect(snapshot.contains("1 embedded frame not inspected; use browser_frames"))
    #expect(snapshot.contains("value=\"Wrong Person\""))
    #expect(!snapshot.contains("s3cret-value"))
    let stopped = describeFormFill([
        "status": "stopped",
        "applied": [0, 1],
        "remaining": [4],
        "reason": "structure changed",
        "newFields": [["name": "Visa country", "type": "text", "required": true]],
        "mismatch": ["index": 9, "observed": "LEAKED"],
    ], tabId: 3)
    #expect(stopped == "stopped in tab 3; applied index 0, 1 kept (not rolled back); remaining index 4 not applied; structure changed; value not retained at index 9; new field \"Visa country\" (text, required); take a new browser_form_snapshot before filling anything else")
    #expect(!stopped.contains("LEAKED"))
    let filled = describeFormFill(["status": "filled", "applied": [0, 1]], tabId: 3)
    #expect(filled == "filled 2 field(s) in tab 3; values retained; no validation errors; form was not submitted")
    let replaced = describeFormFill([
        "status": "filled",
        "applied": [2],
        "note": "the text reached the field, then the page replaced the element, so its value could not be read back — call browser_form_snapshot before filling again",
    ], tabId: 3)
    #expect(replaced.contains("filled 1 field(s) in tab 3"))
    #expect(replaced.contains("call browser_form_snapshot before filling again"))
    let framed = describeFormSnapshot([
        "title": "Sibling A",
        "url": "https://jobs.example/frame-a?token=secret#resume",
        "snapshotId": "frame-snap",
        "frameId": "fabc",
        "fields": [["index": 0, "name": "Full name", "type": "text", "value": "Child A"]],
    ])
    #expect(framed.contains("frame_id: fabc"))
    #expect(framed.contains("[https://jobs.example/frame-a]"))
    #expect(!framed.contains("token"))
    #expect(!framed.contains("secret"))
    let listed = describeFrames([
        "parentOrigin": "https://jobs.example",
        "parentPath": "/apply",
        "frames": [
            ["frameId": "fa", "title": "Sibling A", "origin": "https://jobs.example", "path": "/frame-a", "supported": true, "url": "https://jobs.example/frame-a?token=secret"],
            ["frameId": "fx", "title": "Other", "origin": "https://other.example", "path": "/embed", "supported": false, "reason": "cross-origin frame", "query": "token=secret"],
        ],
    ])
    #expect(listed.contains("frames: 2 in https://jobs.example/apply"))
    #expect(listed.contains("fa https://jobs.example/frame-a \"Sibling A\" supported"))
    #expect(listed.contains("unsupported: cross-origin frame"))
    #expect(listed.contains("file upload in frames is unsupported"))
    #expect(!listed.contains("token"))
    #expect(!listed.contains("secret"))
    if case .success = BrowserFill.validated(tabId: 4, snapshotId: "snap", entries: [["index": 0, "value": "A"]], frameId: " ") {
        Issue.record("blank frame id must be rejected")
    }
}

@Test func cleanupTextRetainsWarnings() {
    let text = describeCloseAllTabs(["closed": 0, "released": 1, "warnings": ["storage unavailable; retained tab"]])
    #expect(text.contains("retained"))
    #expect(text.contains("storage unavailable"))
}
