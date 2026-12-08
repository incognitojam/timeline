import AppKit

// MenuGate holds SwiftUI's updates while a menu is open, so the capture age is
// set on its native item instead. Refresh only the open menu, without polling
// the capture log or changing the capture scheduler. The age is usually the
// widest item, so the menu first reserves the width of the widest age it could
// show, and does not resize as the age changes.
@MainActor
final class RecallAgeMenu {
    private var observers: [NSObjectProtocol] = []
    private var timer: Timer?
    private weak var trackedMenu: NSMenu?
    private var widthReserved = false
    private let lastCapture: () -> Date?

    init(lastCapture: @escaping () -> Date?) {
        self.lastCapture = lastCapture
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let menu = note.object as? NSMenu else { return }
                self?.beginTracking(menu)
            }
        })
        observers.append(center.addObserver(forName: NSMenu.didEndTrackingNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let self, let menu = note.object as? NSMenu, menu === self.trackedMenu else { return }
                self.timer?.invalidate()
                self.timer = nil
                self.trackedMenu = nil
            }
        })
    }

    private func beginTracking(_ menu: NSMenu) {
        timer?.invalidate()
        trackedMenu = menu
        widthReserved = false
        // SwiftUI can populate the menu after didBeginTracking. The first
        // common-mode turn finds the item even in that case.
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let menu = self.trackedMenu,
                      let item = menu.items.first(where: { $0.title.hasPrefix(recallCaptureAgePrefix) }),
                      let title = lastCaptureAge(self.lastCapture(), relativeTo: Date()) else { return }
                if !self.widthReserved {
                    self.widthReserved = true
                    Self.reserveWidth(of: item, in: menu)
                }
                item.title = title
            }
        }
        timer.fireDate = Date()
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    // Measured in the same turn as the title is set, so nothing is drawn between.
    private static func reserveWidth(of item: NSMenuItem, in menu: NSMenu) {
        let now = Date()
        let ages: [TimeInterval] = [59, 59 * 60, 23 * 3600, 6 * 86400, 4 * 7 * 86400, 330 * 86400, 99 * 365 * 86400]
        menu.minimumWidth = 0
        var widest: CGFloat = 0
        for age in ages {
            item.title = lastCaptureAge(now.addingTimeInterval(-age), relativeTo: now) ?? ""
            widest = max(widest, menu.size.width)
        }
        menu.minimumWidth = widest
    }

    deinit {
        timer?.invalidate()
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }
}
