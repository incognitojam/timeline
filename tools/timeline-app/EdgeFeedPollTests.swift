import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@main
struct EdgeFeedPollTests {
    static func main() throws {
        let url = URL(fileURLWithPath: "/feed")
        var poll = EdgeFeedPoll()
        func reply(_ status: Int, _ headers: [String: String]) throws -> Bool {
            try poll.changed(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)!)
        }
        let first = try reply(200, ["ETag": "one"])
        var request = URLRequest(url: url)
        poll.validate(&request)
        precondition(first && request.value(forHTTPHeaderField: "If-None-Match") == "one")
        let limited = try reply(429, ["Retry-After": "600"])
        precondition(!limited && poll.delay == 600)
        let cached = try reply(304, [:])
        precondition(!cached && poll.delay == 60)
        let same = try reply(200, ["ETag": "one"])
        let newer = try reply(200, ["ETag": "two"])
        precondition(!same && newer)
        // A changed reply, then a failed install, as the payload poll sees them.
        poll.retry()
        var retried = URLRequest(url: url)
        poll.validate(&retried)
        precondition(poll.delay == 120 && retried.value(forHTTPHeaderField: "If-None-Match") == nil)
        let afterRetry = try reply(200, ["ETag": "two"])
        precondition(afterRetry && poll.delay == 60)
        poll.retry()
        precondition(poll.delay == 240)
        let afterSecondRetry = try reply(200, ["ETag": "two"])
        precondition(afterSecondRetry)
        poll.settled()
        let unchanged = try reply(200, ["ETag": "two"])
        precondition(!unchanged && poll.delay == 60)
        poll.retry()
        precondition(poll.delay == 120)
        // An install waiting for a job asks again a minute later, however often.
        for _ in 1...3 {
            let waiting = try reply(200, ["ETag": "two"])
            poll.recheck()
            precondition(waiting && poll.delay == 60)
        }
    }
}
