// Opt-in native fixture; opens its own Open panel, never an employer form.
// Build: swiftc scripts/fixtures/native-file-picker.swift -o /tmp/deskhand-picker-fixture
// Run explicitly: DESKHAND_NATIVE_PICKER_FIXTURE=1 /tmp/deskhand-picker-fixture
// Then call file_picker_state(app: "<printed PID>"). To test choose, supply an
// existing disposable file. This UI smoke test is separate from pure tests.
import AppKit
import Foundation

guard ProcessInfo.processInfo.environment["DESKHAND_NATIVE_PICKER_FIXTURE"] == "1" else {
    fputs("Opt-in required: set DESKHAND_NATIVE_PICKER_FIXTURE=1 to open the fixture panel.\n", stderr)
    exit(78)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let panel = NSOpenPanel()
panel.title = "Deskhand native picker fixture"
panel.canChooseFiles = true
panel.canChooseDirectories = false
panel.allowsMultipleSelection = false
print("native picker fixture pid=\(getpid())")
fflush(stdout)
panel.begin { result in
    print(result == .OK ? "fixture selected: \(panel.url?.lastPathComponent ?? "unknown")" : "fixture cancelled")
    fflush(stdout)
    app.terminate(nil)
}
app.run()
