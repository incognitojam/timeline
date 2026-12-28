import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct EdgeFeedPoll {
    private var tag: String?
    private var modified: String?
    private var backoff = 60.0
    // Kept apart from backoff, which every good response resets.
    private var retryBackoff = 60.0
    private(set) var delay = 60.0

    func validate(_ request: inout URLRequest) {
        request.setValue(tag, forHTTPHeaderField: "If-None-Match")
        if tag == nil { request.setValue(modified, forHTTPHeaderField: "If-Modified-Since") }
    }

    mutating func failed() {
        backoff = min(backoff * 2, 3600)
        delay = backoff
    }

    // Treat the resource as changed again at the next poll.
    mutating func recheck() {
        tag = nil
        modified = nil
    }

    // Acting on a changed resource failed: recheck after waiting twice as long
    // as after the last such failure.
    mutating func retry() {
        recheck()
        retryBackoff = min(retryBackoff * 2, 3600)
        delay = max(delay, retryBackoff)
    }

    // Acting on it succeeded, or there was nothing to do.
    mutating func settled() {
        retryBackoff = 60
    }

    mutating func changed(_ response: HTTPURLResponse) throws -> Bool {
        let changed: Bool
        switch response.statusCode {
        case 304:
            changed = false
        case 200:
            let newTag = response.value(forHTTPHeaderField: "ETag")
            let newModified = response.value(forHTTPHeaderField: "Last-Modified")
            guard newTag != nil || newModified != nil else { throw URLError(.badServerResponse) }
            changed = newTag != tag || (newTag == nil && newModified != modified)
            tag = newTag
            modified = newModified
        default:
            failed()
            if let retry = response.value(forHTTPHeaderField: "Retry-After") {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
                let seconds = Double(retry) ?? formatter.date(from: retry)?.timeIntervalSinceNow ?? 0
                if seconds.isFinite { delay = max(delay, min(seconds, 86400)) }
            }
            return false
        }
        delay = 60
        backoff = 60
        return changed
    }
}
