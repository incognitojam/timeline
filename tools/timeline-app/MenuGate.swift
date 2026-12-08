import AppKit
import Combine

// SwiftUI rebuilds MenuBarExtra items whenever state they read changes, even
// while the menu is open: it replaces the native item under the pointer and
// inserts or removes items, which closes an open submenu. The menu observes this
// instead of the controllers. It passes their changes on while no menu is
// open, and once when the last one closes. Text that should change while the
// menu is open is set on its native item (RecallAgeMenu).
@MainActor
final class MenuGate: ObservableObject {
    private var openMenus = Set<ObjectIdentifier>()
    private var pending = false
    private var subscriptions: [AnyCancellable] = []
    private var observers: [NSObjectProtocol] = []

    init() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let menu = note.object as? NSMenu, menu.supermenu == nil else { return }
                self?.openMenus.insert(ObjectIdentifier(menu))
            }
        })
        observers.append(center.addObserver(forName: NSMenu.didEndTrackingNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let self, let menu = note.object as? NSMenu,
                      self.openMenus.remove(ObjectIdentifier(menu)) != nil, self.openMenus.isEmpty, self.pending else { return }
                self.pending = false
                self.objectWillChange.send()
            }
        })
    }

    func watch(_ publishers: [ObservableObjectPublisher]) {
        subscriptions = publishers.map { publisher in
            publisher.sink { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if self.openMenus.isEmpty { self.objectWillChange.send() } else { self.pending = true }
                }
            }
        }
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }
}
