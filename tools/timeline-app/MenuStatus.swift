import AppKit
import SwiftUI

// A status line in the menu: a short label saying what happened and, when
// there is more to say, the full message.
struct MenuStatus {
    let line: String
    var detail: String?
}

// A line without detail is dimmed text. A line with detail is an item ending
// in "…" that shows the full message in an alert, which can copy it.
struct MenuStatusLine: View {
    let status: MenuStatus

    init(_ status: MenuStatus) { self.status = status }
    init(_ line: String, detail: String? = nil) { status = MenuStatus(line: line, detail: detail) }

    var body: some View {
        if let detail = status.detail {
            Button("\(status.line)…") { Self.show(status.line, detail: detail) }
        } else {
            Text(status.line)
        }
    }

    private static func show(_ title: String, detail: String) {
        // After the menu has closed: runModal blocks until dismissed.
        Task { @MainActor in
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = detail
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Copy")
            NSApp.activate()
            if alert.runModal() == .alertSecondButtonReturn {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(detail, forType: .string)
            }
        }
    }
}
