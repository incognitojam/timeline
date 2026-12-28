import AppKit
import Combine
import Sparkle

@MainActor
final class UpdateController: NSObject, ObservableObject, NSApplicationDelegate, SPUUpdaterDelegate {
    @Published private(set) var canCheck = false
    @Published private(set) var issue: MenuStatus?
    // Follow Sparkle's settings, which it keeps in user defaults.
    @Published private(set) var settingsAvailable = false
    @Published private(set) var automaticallyChecks = false
    @Published private(set) var automaticallyDownloads = false
    @Published private(set) var allowsAutomaticDownloads = false
    private var serviceAgent: ServiceAgentController?
    private var controller: SPUStandardUpdaterController?
    private let maintenance = UpdateMaintenance(directory: timelineDataDirectory())
    @Published private var installation = UpdateInstallation()
    private var immediateInstall: (() -> Void)?
    // Sparkle announced it will relaunch the app after installing.
    private var relaunchAnnounced = false
    // Sparkle is installing an automatic update with nobody asking for it. A
    // failed preparation then goes only to the menu: a modal alert would hold
    // the main actor, and with it the service agent's reconcile, until someone
    // dismissed it.
    private var installingUnattended = false

    var updateStaged: Bool { installation.staged }
    var canInstallStagedUpdate: Bool {
        !installation.preparing && (canCheck || immediateInstall != nil)
    }

    override init() {
        var recoveryError: Error?
        let maintenance = UpdateMaintenance(directory: timelineDataDirectory())
        do { try maintenance.recover() } catch { recoveryError = error }
        super.init()
        if let recoveryError { issue = MenuStatus(line: "Update recovery failed", detail: recoveryError.localizedDescription) }
    }

    func configure(serviceAgent: ServiceAgentController, service: ServiceController, servicePayloads: ServicePayloadInstaller) {
        guard self.serviceAgent == nil else { return }
        self.serviceAgent = serviceAgent
        let installed = ServiceAgentController.isRunningFromInstalledLocation()
        let controller = SPUStandardUpdaterController(startingUpdater: installed, updaterDelegate: self, userDriverDelegate: nil)
        self.controller = controller
        if installed {
            let updater = controller.updater
            updater.publisher(for: \.canCheckForUpdates).assign(to: &$canCheck)
            updater.publisher(for: \.automaticallyChecksForUpdates).assign(to: &$automaticallyChecks)
            updater.publisher(for: \.automaticallyDownloadsUpdates).assign(to: &$automaticallyDownloads)
            updater.publisher(for: \.allowsAutomaticUpdates).assign(to: &$allowsAutomaticDownloads)
            if updater.feedURL?.absoluteString == "https://github.com/incognitojam/timeline/releases/download/nightly/appcast.xml" {
                Task { await pollEdgeFeed(updater, servicePayloads: servicePayloads) }
                Task { await pollServicePayloads(updater, service: service, installer: servicePayloads) }
            }
            settingsAvailable = true
        } else {
            issue = MenuStatus(line: "Install Timeline in Applications to enable updates.")
        }
    }

    // Edge Macs that install updates automatically check the feed every minute
    // instead of Sparkle's schedule, and install service payloads unasked.
    private func followsEdgeAutomatically(_ updater: SPUUpdater, feed: URL) -> Bool {
        updater.automaticallyChecksForUpdates && updater.automaticallyDownloadsUpdates &&
            updater.feedURL == feed && !updater.sessionInProgress && !installation.staged
    }

    // An app update waits for a service payload install in progress, which
    // would otherwise restart the service again a minute later.
    private func pollEdgeFeed(_ updater: SPUUpdater, servicePayloads: ServicePayloadInstaller) async {
        guard let feed = updater.feedURL else { return }
        var poll = EdgeFeedPoll()
        func enabled() -> Bool { followsEdgeAutomatically(updater, feed: feed) && !servicePayloads.installing }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(poll.delay), clock: .suspending)
            guard enabled(), !Task.isCancelled else { continue }
            var request = URLRequest(url: feed, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            request.httpMethod = "HEAD"
            poll.validate(&request)
            do {
                let (_, response) = try await URLSession.shared.data(for: request)
                guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
                guard enabled() else { continue }
                if try poll.changed(http) {
                    updater.checkForUpdatesInBackground()
                }
            } catch {
                poll.failed()
                NSLog("Edge feed check failed: %@", error.localizedDescription)
            }
        }
    }

    // The same schedule for service-payload.json: an install runs on the
    // manifest each changed response carries, and again after a back-off if
    // it failed or was refused, or at the next poll if it waits for a job.
    private func pollServicePayloads(_ updater: SPUUpdater, service: ServiceController, installer: ServicePayloadInstaller) async {
        guard let feed = updater.feedURL else { return }
        // A trial left unfinished at the last quit needs no network to finish.
        await installer.finishPendingTrial(service: service)
        var poll = EdgeFeedPoll()
        func wanted() -> Bool { followsEdgeAutomatically(updater, feed: feed) }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(poll.delay), clock: .suspending)
            guard wanted() else {
                // A check for an app update is brief, so it does not restart
                // the wait's hour. A staged one takes over from the wait.
                if installation.staged || !updater.sessionInProgress { installer.endJobWait() }
                continue
            }
            guard !installer.installing, !Task.isCancelled else { continue }
            var request = URLRequest(url: servicePayloadReleaseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            poll.validate(&request)
            do {
                let (published, response) = try await URLSession.shared.data(for: request)
                guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
                if http.statusCode >= 400, http.statusCode != 404 {
                    logServicePayloadEvent("Service payload check failed: HTTP \(http.statusCode)")
                }
                // A 404, before any payload is published, backs off quietly.
                guard wanted(), !installer.installing, try poll.changed(http) else { continue }
                switch await installer.installUnattended(service: service, published: published,
                                                         updateStaged: { self.installation.staged }, wanted: wanted) {
                case .settled: poll.settled()
                case .retryLater: poll.retry()
                case .waitingForJob: poll.recheck()
                }
            } catch {
                poll.failed()
                let error = error as NSError
                logServicePayloadEvent("Service payload check failed: \(error.domain) error \(error.code)")
            }
        }
    }

    func checkForUpdates() {
        if let immediateInstall {
            // Sparkle announces a relaunch only once, and the immediate
            // handler installs and relaunches.
            relaunchAnnounced = true
            installingUnattended = false
            immediateInstall()
        } else {
            controller?.checkForUpdates(nil)
        }
    }

    func setAutomaticallyChecks(_ enabled: Bool) {
        controller?.updater.automaticallyChecksForUpdates = enabled
    }

    func setAutomaticallyDownloads(_ enabled: Bool) {
        controller?.updater.automaticallyDownloadsUpdates = enabled
    }

    func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
        installation.stage()
    }

    func updater(_ updater: SPUUpdater, didExtractUpdate item: SUAppcastItem) {
        installation.stage()
    }

    func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                 immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
        installation.stage()
        // Retain the handler so the menu can retry after refused termination.
        immediateInstall = immediateInstallHandler
        installingUnattended = true
        immediateInstallHandler()
        return true
    }

    func updaterWillRelaunchApplication(_ updater: SPUUpdater) {
        relaunchAnnounced = true
    }

    func updater(_ updater: SPUUpdater, userDidMake choice: SPUUserUpdateChoice,
                 forUpdate item: SUAppcastItem, state: SPUUserUpdateState) {
        installation.recordChoice(skipped: choice == .skip, installerRunning: state.stage == .installing)
    }

    // Sparkle waits for this app to terminate before replacing its bundle.
    // Refusing termination prevents replacement if preparation fails.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        switch installation.terminationDecision {
        case .allow: return .terminateNow
        case .wait: return .terminateLater
        case .prepare: break
        }
        let unattended = installingUnattended
        installingUnattended = false
        guard let serviceAgent else {
            issue = MenuStatus(line: "Update paused: the service agent is not ready.")
            return .terminateCancel
        }
        installation.beginPreparation()
        issue = nil
        let maintenance = self.maintenance
        Task {
            do {
                try await serviceAgent.suspendForUpdate()
                try await Task.detached(priority: .utility) {
                    try maintenance.prepare {
                        let target = serviceLaunchAgentConfig.launchdTarget
                        guard let status = runCommand("/bin/launchctl", ["print", target]) else {
                            throw Self.stopError("Could not check the service LaunchAgent.")
                        }
                        // launchctl print uses ESRCH (3) when the job is absent.
                        if status.terminationStatus == 3 { return }
                        guard status.succeeded else { throw Self.stopError("Could not check the service LaunchAgent.") }
                        guard let stopped = runCommand("/bin/launchctl", ["bootout", "--wait", target]), stopped.succeeded else {
                            throw Self.stopError("Could not stop the service before updating.")
                        }
                    }
                }.value
                guard installation.completePreparation() else {
                    try maintenance.recover()
                    installation.resetPreparation()
                    serviceAgent.resumeAfterUpdate()
                    relaunchAnnounced = false
                    sender.reply(toApplicationShouldTerminate: false)
                    return
                }
                if relaunchAnnounced {
                    NotificationCenter.default.post(name: .timelineQuittingForUpdate, object: nil)
                }
                sender.reply(toApplicationShouldTerminate: true)
            } catch {
                installation.resetPreparation()
                serviceAgent.resumeAfterUpdate()
                issue = MenuStatus(line: "Update paused", detail: error.localizedDescription)
                // A later quit is not this relaunch; a retry announces again.
                relaunchAnnounced = false
                sender.reply(toApplicationShouldTerminate: false)
                if unattended {
                    NSLog("Update paused: %@", error.localizedDescription)
                    return
                }
                let alert = NSAlert()
                alert.messageText = "Timeline could not prepare the update"
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
        return .terminateLater
    }

    func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
        installation.discard()
        recoverAfterCycle()
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
        installation.finishCycle(failed: error != nil)
        recoverAfterCycle()
    }

    private func recoverAfterCycle() {
        immediateInstall = nil
        relaunchAnnounced = false
        installingUnattended = false
        guard !installation.staged, installation.prepared else { return }
        do {
            try maintenance.recover()
            installation.resetPreparation()
            serviceAgent?.resumeAfterUpdate()
        } catch {
            issue = MenuStatus(line: "Update recovery failed", detail: error.localizedDescription)
        }
    }

    nonisolated private static func stopError(_ message: String) -> NSError {
        NSError(domain: "TimelineUpdateController", code: 1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }
}
