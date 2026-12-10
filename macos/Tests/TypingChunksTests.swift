import Testing

@testable import deskhand

// type_text sends text as unicode key events in small chunks. A chunk that
// begins with a control character becomes a key-binding command in AppKit
// (insertNewline:, insertTab:) and the rest of that chunk is dropped, so line
// breaks and tabs must be real key presses of their own.

private func reassemble(_ chunks: [TypingChunk]) -> String {
    chunks.map { chunk -> String in
        switch chunk {
        case .text(let text): return text
        case .key(.return): return "\n"
        case .key(.tab): return "\t"
        }
    }.joined()
}

@Test func typingChunksSendsANewlineAsItsOwnReturnKey() {
    #expect(typingChunks("0123456789abcdef\nnpm: the deskhand rest") == [
        .text("0123456789abcdef"),
        .key(.return),
        .text("npm: the deskhan"),
        .text("d rest"),
    ])
}

@Test func typingChunksKeepsTheRealMultiLineTextIntact() {
    let text = "GitHub: the deskhand-mcp repo, a background computer-use MCP server for macOS, Windows and Linux.\nMCP docs: introduction to the Model Context Protocol, an open standard connecting AI apps to external systems.\nnpm: the deskhand-mcp package, an npx launcher that downloads and runs the native Deskhand binary."
    #expect(text.count == 307)
    let chunks = typingChunks(text)
    for chunk in chunks {
        if case .text(let run) = chunk {
            #expect(!run.isEmpty)
            #expect(run.count <= 16)
            #expect(!run.contains("\n") && !run.contains("\r") && !run.contains("\t"))
        }
    }
    #expect(chunks.filter { $0 == .key(.return) }.count == 2)
    #expect(reassemble(chunks) == text)
}

@Test func typingChunksTreatsCRLFAsOneReturn() {
    #expect(typingChunks("a\r\nb") == [.text("a"), .key(.return), .text("b")])
    #expect(typingChunks("\r\n") == [.key(.return)])
    #expect(typingChunks("a\rb") == [.text("a"), .key(.return), .text("b")])
}

@Test func typingChunksSendsATabAsItsOwnKey() {
    #expect(typingChunks("a\tb") == [.text("a"), .key(.tab), .text("b")])
    #expect(typingChunks("\n\n\t") == [.key(.return), .key(.return), .key(.tab)])
}

@Test func typingChunksOfNothingIsNothing() {
    #expect(typingChunks("") == [])
}

@Test func typingChunksSplitsLongRunsAtSixteen() {
    #expect(typingChunks(String(repeating: "x", count: 33)) == [
        .text(String(repeating: "x", count: 16)),
        .text(String(repeating: "x", count: 16)),
        .text("x"),
    ])
    #expect(typingChunks("abcdef", size: 4) == [.text("abcd"), .text("ef")])
}

@Test func typingChunksKeepsEmojiAndAccentsWhole() {
    let text = "café 👩‍👩‍👧 naïve"
    #expect(reassemble(typingChunks(text, size: 3)) == text)
}

// MARK: - post-typing check

@Test func typedTextCheckWarnsOnlyWhenTheFieldLacksTheText() {
    #expect(typedTextWarning(typed: "hello", before: "", after: "hello") == nil)
    #expect(typedTextWarning(typed: "hello", before: "say ", after: "say hello!") == nil)
    #expect(typedTextWarning(typed: "a\nb", before: "", after: "a\nb") == nil)
    // A field may store a typed newline as a carriage return.
    #expect(typedTextWarning(typed: "a\nb", before: "", after: "a\rb") == nil)
    #expect(typedTextWarning(typed: "a\nnd", before: "", after: "a\nNd") != nil)
    // Unreadable before or after: no claim either way.
    #expect(typedTextWarning(typed: "hello", before: nil, after: "x") == nil)
    #expect(typedTextWarning(typed: "hello", before: "", after: nil) == nil)
    // Nothing changed at all is worth a warning too.
    #expect(typedTextWarning(typed: "hello", before: "", after: "") != nil)
    #expect(typedTextWarning(typed: "", before: "", after: "") == nil)
}

@Test func typingKeysPressReturnAndTab() {
    guard case .success(let ret) = resolveKey(TypingKey.return.keyName),
          case .success(let tab) = resolveKey(TypingKey.tab.keyName) else {
        Issue.record("return or tab did not resolve")
        return
    }
    #expect(ret.code == 36 && !ret.shift)
    #expect(tab.code == 48 && !tab.shift)
}
