import Foundation
import SwiftUI
import AppKit
import ServiceManagement

// The same executable runs as the app or, started by the app, as its OCR
// worker, before any app state, UI, updater or service agent is created.
@main
enum TimelineMain {
    @MainActor
    static func main() {
        if CommandLine.arguments.dropFirst().first == RecallOCR.workerFlag { RecallOCR.runWorker() }
        TimelineApp.main()
    }
}

// Owns the controllers without observing them (@State, not @StateObject), so
// their changes reach the menu only through MenuGate and the icon only through
// MenuBarIcon. An observed change here would make SwiftUI reapply the menu's
// titles while it is open.
struct TimelineApp: App {
    @State private var recall = RecallController()
    @State private var loginItems = LoginItemController()
    @State private var service = ServiceController()
    @NSApplicationDelegateAdaptor(UpdateController.self) private var updates
    @State private var serviceAgent = ServiceAgentController(config: serviceLaunchAgentConfig)
    @State private var remoteAccess = RemoteAccessController()
    @State private var servicePayloads = ServicePayloadInstaller()
    @State private var menuGate = MenuGate()

    var body: some Scene {
        MenuBarExtra {
            TimelineMenu(gate: menuGate, recall: recall, loginItems: loginItems, service: service, updates: updates,
                         serviceAgent: serviceAgent, remoteAccess: remoteAccess, servicePayloads: servicePayloads)
        } label: {
            MenuBarIcon(recall: recall, service: service, remoteAccess: remoteAccess)
                .onAppear {
                    updates.configure(serviceAgent: serviceAgent, service: service, servicePayloads: servicePayloads)
                    menuGate.watch([recall.objectWillChange, loginItems.objectWillChange, service.objectWillChange,
                                    updates.objectWillChange, serviceAgent.objectWillChange,
                                    remoteAccess.objectWillChange, servicePayloads.objectWillChange])
                }
        }
        .menuBarExtraStyle(.menu)
    }
}

// Observes only the gate (MenuGate.swift), so it is redrawn while the menu is closed.
struct TimelineMenu: View {
    @ObservedObject var gate: MenuGate
    let recall: RecallController
    let loginItems: LoginItemController
    let service: ServiceController
    let updates: UpdateController
    let serviceAgent: ServiceAgentController
    let remoteAccess: RemoteAccessController
    let servicePayloads: ServicePayloadInstaller

    var body: some View {
        // A menu draws Text as a dimmed, disabled item: status lines
        // are Text so they read differently from the actions.
        menuContent
            // macOS 27 hides menu item symbols unless asked to show them.
            .labelStyle(.titleAndIcon)
    }

    // Toggles read the value they were drawn with: the gate can hold an open
    // menu's checkmark after the controller changes, and a click must flip
    // what the user saw.
    @ViewBuilder private var menuContent: some View {
        if service.status != .running {
            serviceStatusText
            restartServiceButton
        }
        if let issue = serviceAgent.issueText {
            Text(issue)
        }
        if let other = serviceAgent.otherInstalledCopy {
            Text("Timeline is also installed at \((other.path as NSString).abbreviatingWithTildeInPath)")
            Button("Show Other Copy in Finder") {
                NSWorkspace.shared.activateFileViewerSelecting([other])
            }
        }
        if serviceAgent.requiresApproval {
            Button("Approve Service in Login Items Settings") {
                SMAppService.openSystemSettingsLoginItems()
            }
        }

        Button("Open Timeline", systemImage: "arrow.up.forward.app") {
            service.openTimeline()
        }

        Divider()

        remoteAccessSection

        Divider()

        Toggle("Record Screen", isOn: Binding(
            get: { [shown = recall.isRecordingEnabled] in shown },
            set: { recall.setRecording($0) }
        ))

        recallStatusText
        if let age = recall.lastCaptureAgeString {
            Text(age)
        }
        if let issue = recall.issue {
            MenuStatusLine(issue)
        }
        if recall.needsPermission {
            Button("Allow Timeline to Record Screen…") {
                recall.setRecording(true)
            }
            Text("Enable Timeline in Settings, then quit and reopen it.")
        } else if recall.status == .notCapturing && !recall.captureStuck {
            Button("Open Screen Recording Settings…") {
                recall.openPermissionSettings()
            }
        }

        Divider()

        if loginItems.requiresApproval {
            Button("Approve in Login Items Settings") {
                SMAppService.openSystemSettingsLoginItems()
            }
        }
        if updates.updateStaged {
            Button("Install Update and Relaunch…") { updates.checkForUpdates() }
                .disabled(!updates.canInstallStagedUpdate)
        }
        if let issue = updates.issue { MenuStatusLine(issue) }
        if let status = servicePayloads.statusLine { MenuStatusLine(status) }

        Menu("Settings", systemImage: "gearshape") {
            Toggle("Launch at Login", isOn: Binding(
                get: { [shown = loginItems.isEnabled] in shown },
                set: { loginItems.setEnabled($0) }
            ))
            if service.status == .running {
                restartServiceButton
            }
            Button("Check for Updates…", systemImage: "arrow.down.circle") {
                updates.checkForUpdates()
            }
            .disabled(!updates.canCheck)
            Button("Install Service Update…", systemImage: "shippingbox") {
                servicePayloads.install(service: service) { updates.updateStaged }
            }
            .disabled(servicePayloads.installing)
            Toggle("Check for Updates Automatically", isOn: Binding(
                get: { [shown = updates.automaticallyChecks] in shown },
                set: { updates.setAutomaticallyChecks($0) }
            ))
            .disabled(!updates.settingsAvailable)
            Toggle("Download and Install Updates Automatically", isOn: Binding(
                get: { [shown = updates.automaticallyDownloads] in shown },
                set: { updates.setAutomaticallyDownloads($0) }
            ))
            .disabled(!updates.settingsAvailable || !updates.allowsAutomaticDownloads)
            if let version = service.runningVersion.flatMap({ $0.version ?? $0.commit }) {
                Divider()
                Text("Version \(version)")
            }
            // A service payload runs newer JavaScript than the app bundle's.
            if let build = service.runningVersion?.build,
               let appBuild = Bundle.main.infoDictionary?["CFBundleVersion"] as? String,
               build != appBuild {
                Text("Service build \(build), app build \(appBuild)")
            }
        }

        Button("Quit Timeline", systemImage: "xmark.rectangle") {
            remoteAccess.prepareForOwnerQuit()
            NSApplication.shared.terminate(nil)
        }
            .keyboardShortcut("q")
    }

    // Shown only while the service is not healthy.
    @ViewBuilder private var serviceStatusText: some View {
        switch service.status {
        case .checking: Text("Service: checking...")
        case .starting: Text("Service: starting…")
        case .running: EmptyView()
        case .notResponding:
            if let error = service.configurationError {
                MenuStatusLine("Service: configuration error", detail: error)
            } else {
                Text("Service: not responding")
            }
        }
    }

    private var restartServiceButton: some View {
        Button("Restart Service", systemImage: "arrow.clockwise") {
            service.restartService()
        }
    }

    @ViewBuilder private var remoteAccessSection: some View {
        switch remoteAccess.state {
        case .notSetUp:
            Text("Remote Access: off")
            Button("Set Up Remote Access…") { remoteAccess.setUp() }
        case .notInstalled:
            Text("Remote Access: Tailscale not installed")
            Text("Install with: brew install tailscale")
        case .starting:
            Text("Remote Access: starting…")
        case .needsLogin:
            Text("Remote Access: needs login")
            Button("Log In to Tailscale…") { remoteAccess.logIn() }
        case .loggingIn:
            Text("Remote Access: waiting for browser authorization…")
            if remoteAccess.canRetryLogin {
                // Retrying invalidates the pending auth URL (new node key).
                Button("Retry Login…") { remoteAccess.logIn() }
            }
        case .running, .publicAccess:
            EmptyView()
        case .unconfirmed:
            Text("Remote Access: could not confirm it is tailnet only")
            Text("Turn Remote Access off if this persists.")
        }

        if publicAccessSwitchShown {
            Toggle("Public Access", isOn: Binding(
                get: { [shown = publicAccessOn] in shown },
                set: { $0 ? remoteAccess.makePublic() : remoteAccess.endPublicAccess() }
            ))
            .disabled(remoteAccess.makingPublic && !isPublic)
            publicAccessStatus
        }

        switch remoteAccess.publicAccessFailure {
        case .funnelNotEnabled(let enableURL):
            Text("Could not make public: \(PublicAccessFailure.funnelNotEnabledText)")
            Text(PublicAccessFailure.enableFunnelHint)
            if let enableURL {
                Button(PublicAccessFailure.enableFunnelLabel) { _ = NSWorkspace.shared.open(enableURL) }
            }
        case .other(let reason):
            MenuStatusLine("Could not make public", detail: reason)
        case nil:
            EmptyView()
        }

        switch remoteAccess.state {
        case .notSetUp:
            EmptyView()
        case .running(let dnsName), .publicAccess(let dnsName, _):
            copyURLButton
            remoteAccessMenu(dnsName: dnsName)
        case .notInstalled, .starting, .needsLogin, .loggingIn, .unconfirmed:
            turnOffRemoteAccessButton
        }

        if let issue = remoteAccess.agentIssueText {
            Text(issue)
        }
        if remoteAccess.requiresApproval {
            Button("Approve Remote Access in Login Items Settings") {
                SMAppService.openSystemSettingsLoginItems()
            }
        }
    }

    private var copyURLButton: some View {
        let label: String
        switch (remoteAccess.state, remoteAccess.reachability) {
        case (.publicAccess, .reachable?), (.running, _):
            label = "Copy URL"
        default:
            label = "Copy URL (not confirmed reachable)"
        }
        return Button(label, systemImage: "doc.on.doc") { remoteAccess.copyURL() }
    }

    private var turnOffRemoteAccessButton: some View {
        Button("Turn Off Remote Access", systemImage: "power") { remoteAccess.turnOff() }
    }

    // A switch while Remote Access runs, or to stop an update from resuming it.
    private var publicAccessSwitchShown: Bool {
        switch remoteAccess.state {
        case .running, .publicAccess: return true
        default: return remoteAccess.resumingPublicAccess
        }
    }

    private var isPublic: Bool {
        if case .publicAccess = remoteAccess.state { return true }
        return false
    }

    private var publicAccessOn: Bool {
        isPublic || remoteAccess.makingPublic || remoteAccess.resumingPublicAccess
    }

    // One line under the Public Access switch.
    @ViewBuilder private var publicAccessStatus: some View {
        if remoteAccess.resumingPublicAccess {
            Text("Resumes after the update")
        } else if case .publicAccess(_, let until) = remoteAccess.state {
            let end = until.formatted(date: Calendar.current.isDateInToday(until) ? .omitted : .abbreviated, time: .shortened)
            switch remoteAccess.reachability {
            case .reachable:
                Text(remoteAccess.publicAccessMayExtend ? "Public until \(end), extends while in use" : "Public until \(end)")
            case .unconfirmed(let reason):
                Text("Public until \(end), not confirmed reachable")
                MenuStatusLine("Last check failed", detail: reason)
                Button("Check Again", systemImage: "arrow.clockwise") { remoteAccess.checkReachabilityAgain() }
            case .checking, nil:
                Text("Public until \(end), checking reachability…")
            }
        } else if remoteAccess.makingPublic {
            Text("Making public…")
        } else {
            Text("Tailnet only")
        }
    }

    private func remoteAccessMenu(dnsName: String) -> some View {
        Menu("Remote Access", systemImage: "network") {
            Text(dnsName)
            Divider()
            turnOffRemoteAccessButton
        }
    }

    // Only states the ticked Record Screen toggle does not already say.
    @ViewBuilder private var recallStatusText: some View {
        switch recall.status {
        case .recording: EmptyView()
        case .notCapturing: Text("Recall: not capturing")
        case .paused: Text("Recall: paused")
        }
    }
}

struct MenuBarIcon: View {
    @ObservedObject var recall: RecallController
    @ObservedObject var service: ServiceController
    @ObservedObject var remoteAccess: RemoteAccessController

    // A template image, so macOS colours it like the other menu bar icons.
    private static let logo: NSImage = {
        guard let url = Bundle.main.url(forResource: "MenuBarIcon", withExtension: "svg"),
              let image = NSImage(contentsOf: url) else { fatalError("MenuBarIcon.svg is missing from the app") }
        image.isTemplate = true
        image.accessibilityDescription = "Timeline"
        return image
    }()

    var body: some View { icon }

    // macOS shows when the screen is being recorded, so recording and pausing
    // leave the logo alone.
    private var icon: Image {
        if case .publicAccess = remoteAccess.state {
            return Image(systemName: "globe")
        }
        if service.status == .notResponding || recall.status == .notCapturing {
            return Image(systemName: "exclamationmark.triangle.fill")
        }
        return Image(nsImage: Self.logo)
    }
}
