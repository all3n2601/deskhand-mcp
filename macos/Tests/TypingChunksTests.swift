import Testing

@testable import deskhand

// type_text sends text as unicode key events in small chunks. AppKit turns a
// unicode event that BEGINS with a control character into a key-binding
// command (insertNewline:, insertTab:) and drops the rest of that event, while
// a control character inside an event is inserted literally. So line breaks
// and tabs stay literal text (never Return or Tab presses, which would send a
// chat message or move focus into another field), and no chunk may start
// with a control character.

private let budget = 20

private func isControlStart(_ chunk: String) -> Bool {
    guard let first = chunk.unicodeScalars.first else { return false }
    return first.properties.generalCategory == .control || first.properties.generalCategory == .format
}

/// The invariants every split must keep.
private func expectWellFormed(_ chunks: [String], of text: String, sourceLocation: SourceLocation = #_sourceLocation) {
    #expect(chunks.joined() == text, sourceLocation: sourceLocation)
    // Never splits a Character: the chunks' characters are the text's.
    #expect(chunks.flatMap { Array($0) } == Array(text), sourceLocation: sourceLocation)
    for chunk in chunks {
        #expect(!chunk.isEmpty, sourceLocation: sourceLocation)
        // A lone Character over the budget is the only chunk allowed past it.
        #expect(chunk.utf16.count <= budget || chunk.count == 1, sourceLocation: sourceLocation)
    }
}

/// Chunks after the first that start with a control character.
private func controlStarts(_ chunks: [String]) -> [String] {
    chunks.dropFirst().filter(isControlStart)
}

@Test func typingChunksAttachesANewlineToThePreviousChunk() {
    // The newline would start the second chunk; it ends the first instead.
    #expect(typingChunks("0123456789abcdef\nnpm: the deskhand rest") == [
        "0123456789abcdef\n",
        "npm: the deskhan",
        "d rest",
    ])
}

@Test func typingChunksKeepsTheRealMultiLineTextIntact() {
    let text = "GitHub: the deskhand-mcp repo, a background computer-use MCP server for macOS, Windows and Linux.\nMCP docs: introduction to the Model Context Protocol, an open standard connecting AI apps to external systems.\nnpm: the deskhand-mcp package, an npx launcher that downloads and runs the native Deskhand binary."
    #expect(text.count == 307)
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(chunks.allSatisfy { !isControlStart($0) })
    #expect(chunks.allSatisfy { $0.utf16.count <= budget })
}

@Test func typingChunksSendsLeadingControlCharactersOneAtATime() {
    // Nothing comes before them, so each is its own one-character event.
    #expect(typingChunks("\nhello") == ["\n", "hello"])
    #expect(typingChunks("\n\tab") == ["\n", "\t", "ab"])
    #expect(typingChunks("\n") == ["\n"])
}

@Test func typingChunksKeepsCRLFTogether() {
    #expect(typingChunks("a\r\nb") == ["a\r\nb"])
    #expect(typingChunks("\r\n") == ["\r\n"])
    let text = "0123456789abcdef\r\nnext line"
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(controlStarts(chunks).isEmpty)
    #expect(chunks[0] == "0123456789abcdef\r\n")
}

@Test func typingChunksAttachesConsecutiveNewlinesAtABoundary() {
    // The first newline lands where the second chunk would begin.
    let text = "0123456789abcde" + "a\n\n\nb" + "rest of it"
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(controlStarts(chunks).isEmpty)
    #expect(chunks[0] == "0123456789abcdea\n\n\n")
    #expect(chunks[1].hasPrefix("b"))
}

@Test func typingChunksSplitsEarlierWhenControlsWouldOverflowTheBudget() {
    // 18 ordinary characters fill most of the budget; three newlines cannot
    // join them, so the chunk is cut before its last ordinary character,
    // which carries the newlines into the next chunk.
    let text = String(repeating: "x", count: 15) + "abc" + "\n\n\n" + "tail"
    let chunks = typingChunks(text, size: 18)
    expectWellFormed(chunks, of: text)
    #expect(controlStarts(chunks).isEmpty)
    #expect(chunks.allSatisfy { $0.utf16.count <= budget })
}

@Test func typingChunksAttachesEscapeAndBackspaceAtABoundary() {
    for control in ["\u{1B}", "\u{8}", "\u{7F}", "\u{0C}", "\t", "\r"] {
        let text = "0123456789abcdef" + control + "after the control"
        let chunks = typingChunks(text)
        expectWellFormed(chunks, of: text)
        #expect(controlStarts(chunks).isEmpty, "\(control.unicodeScalars.first!.value)")
        #expect(chunks[0] == "0123456789abcdef" + control)
    }
}

@Test func typingChunksTreatsFormatCharactersAsControls() {
    // U+200B ZERO WIDTH SPACE is Cf: it must not start a chunk either.
    let text = "0123456789abcdef\u{200B}word"
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(controlStarts(chunks).isEmpty)
}

@Test func typingChunksFallsBackToSingleEventsForAnOverlongControlRun() {
    // One ordinary character cannot carry 30 newlines within the budget, so
    // the newlines that do not fit go one per event.
    let text = "a" + String(repeating: "\n", count: 30) + "b"
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(chunks.allSatisfy { $0.utf16.count <= budget })
}

@Test func typingChunksBudgetsEmojiByUTF16Units() {
    // Flags are 4 units, a ZWJ family 8: 16 Characters would be far past the
    // 20-unit limit of CGEventKeyboardSetUnicodeString.
    let emoji = ["🇺🇸", "🇯🇵", "👩‍👩‍👧", "🇫🇷", "👨‍👩‍👧‍👦", "🇩🇪", "🇮🇳", "👩‍👩‍👧", "🇧🇷", "🇨🇦", "👨‍👩‍👧‍👦", "🇮🇹"]
    let text = emoji.joined()
    #expect(text.count == 12)
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(chunks.allSatisfy { $0.utf16.count <= budget })
    #expect(chunks.count > 1)
}

@Test func typingChunksSendsAnOversizedCharacterAlone() {
    let huge = "e" + String(repeating: "\u{0301}", count: 25)
    #expect(huge.count == 1 && huge.utf16.count == 26)
    let text = "ab" + huge + "\ncd"
    let chunks = typingChunks(text)
    expectWellFormed(chunks, of: text)
    #expect(chunks.contains(huge))
    #expect(controlStarts(chunks).filter { $0 != "\n" }.isEmpty)
}

@Test func typingChunksOfNothingIsNothing() {
    #expect(typingChunks("") == [])
}

@Test func typingChunksSplitsLongRunsAtSixteen() {
    #expect(typingChunks(String(repeating: "x", count: 33)) == [
        String(repeating: "x", count: 16),
        String(repeating: "x", count: 16),
        "x",
    ])
    #expect(typingChunks("abcdef", size: 4) == ["abcd", "ef"])
}

@Test func typingChunksKeepsEmojiAndAccentsWhole() {
    let text = "café 👩‍👩‍👧 naïve"
    expectWellFormed(typingChunks(text, size: 3), of: text)
}

// MARK: - post-typing check

@Test func typedTextCheckWarnsOnlyWhenTheFieldLacksTheText() {
    #expect(typedTextWarning(typed: "hello", before: "", after: "hello") == nil)
    #expect(typedTextWarning(typed: "hello", before: "say ", after: "say hello!") == nil)
    #expect(typedTextWarning(typed: "a\nb", before: "", after: "a\nb") == nil)
    #expect(typedTextWarning(typed: "hello", before: "", after: "hellp") != nil)
    // Unreadable before or after: no claim either way.
    #expect(typedTextWarning(typed: "hello", before: nil, after: "x") == nil)
    #expect(typedTextWarning(typed: "hello", before: "", after: nil) == nil)
    // Nothing changed at all is worth a warning too.
    #expect(typedTextWarning(typed: "hello", before: "", after: "") != nil)
    #expect(typedTextWarning(typed: "", before: "", after: "") == nil)
}

@Test func typedTextCheckComparesOnlyTheTextBeforeTheFirstBreak() {
    // A single-line field may drop or convert what follows a line break or
    // tab, so only the first line is held to account.
    #expect(typedTextWarning(typed: "user\tpass", before: "", after: "user") == nil)
    #expect(typedTextWarning(typed: "line one\nline two", before: "", after: "line one line two") == nil)
    #expect(typedTextWarning(typed: "line one\r\nline two", before: "", after: "line one") == nil)
    #expect(typedTextWarning(typed: "line one\nline two", before: "", after: "line on") != nil)
}

@Test func typedTextCheckRequiresTheValueToChange() {
    // The typed text was already there: finding it proves nothing.
    #expect(typedTextWarning(typed: "hello", before: "hello", after: "hello") != nil)
    // Typing only a line break: the value must still have changed.
    #expect(typedTextWarning(typed: "\n", before: "abc", after: "abc") != nil)
    #expect(typedTextWarning(typed: "\n", before: "abc", after: "abc\n") == nil)
}

@Test func typedTextWarningDoesNotSuggestRetypingBlindly() {
    for warning in [
        typedTextWarning(typed: "hello", before: "", after: ""),
        typedTextWarning(typed: "hello", before: "", after: "x"),
    ] {
        let text = warning ?? ""
        #expect(text.hasPrefix("warning:"))
        #expect(text.contains("read_text"))
        #expect(text.contains("before typing again"))
    }
}
