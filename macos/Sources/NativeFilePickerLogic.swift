import Foundation
import CoreFoundation

/// Pure rules shared by native discovery and fixture tests. An Open button alone
/// is never enough to classify an arbitrary application dialog as a file picker.
struct NativePickerSignals {
    var role: String
    var identifier: String
    var buttonLabels: [String]
    var hasFileBrowser: Bool
}

enum NativePickerPresence: Equatable {
    case present
    case confirmedAbsent
    case unknown
}

enum NativePickerRules {
    static func closurePresence(treeComplete: Bool, originalFound: Bool, originalInvalid: Bool,
                                identityValid: Bool) -> NativePickerPresence {
        guard identityValid else { return .unknown }
        if originalFound { return .present }
        return treeComplete && originalInvalid ? .confirmedAbsent : .unknown
    }

    static func validatedWindow(_ raw: Any?) -> Result<Int?, String> {
        guard let raw else { return .success(nil) }
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue >= 0,
              number.doubleValue.rounded(.towardZero) == number.doubleValue,
              number.doubleValue < Double(Int.max) else {
            return .failure("invalid_arguments: window must be a nonnegative integer")
        }
        return .success(number.intValue)
    }

    static func validatedTimeout(_ raw: Any?) -> Result<Double, String> {
        guard let raw else { return .success(5) }
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, (1...15).contains(number.doubleValue) else {
            return .failure("invalid_arguments: timeout_seconds must be a finite number between 1 and 15")
        }
        return .success(number.doubleValue)
    }

    static func isOpenPanel(_ s: NativePickerSignals) -> Bool {
        let buttons = Set(s.buttonLabels.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) })
        guard ["AXSheet", "AXDialog", "AXWindow"].contains(s.role),
              buttons.contains("cancel"),
              !buttons.contains("save"),
              !buttons.isDisjoint(with: ["open", "choose", "select"])
        else { return false }
        return s.identifier.lowercased().contains("openpanel") || s.hasFileBrowser
    }

    static func validatedFile(_ path: String) -> Result<URL, String> {
        guard path.hasPrefix("/"), !path.contains("\0"), !path.contains("\n"), !path.contains("\r") else {
            return .failure("invalid_arguments: path must be an absolute local file path without control characters")
        }
        let url = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey]), values.isRegularFile == true else {
            return .failure("invalid_arguments: the selected path must exist and be a regular file")
        }
        guard FileManager.default.isReadableFile(atPath: url.path) else {
            return .failure("permission_denied: the selected file is not readable")
        }
        return .success(url)
    }

    static func selectionError(candidateCount: Int) -> String? {
        if candidateCount == 0 { return "not_found: no accessible native Open panel is linked to the requested app/window" }
        if candidateCount > 1 { return "ambiguous_picker: multiple Open panels are linked to the target; inspect and scope to one window" }
        return nil
    }

    static func canUseKeyboard(backgroundOnly: Bool, appActive: Bool, windowFocused: Bool) -> Bool {
        !backgroundOnly && appActive && windowFocused
    }

    static func fileURLMatches(_ raw: String, expected: URL) -> Bool {
        guard let url = URL(string: raw), url.isFileURL else { return false }
        return url.standardizedFileURL.resolvingSymlinksInPath() == expected
    }
}
