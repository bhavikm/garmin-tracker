import Foundation

/// Read-only Garmin Connect Personal API endpoints used by the menu bar.
/// Paths match `cloud_dashboard/personal/garmin.js`.
public enum Endpoint: String, CaseIterable, Sendable {
    case daily, heartRate = "heart_rate", sleep

    func path(_ day: String) -> String {
        switch self {
        case .daily: "/usersummary-service/usersummary/daily?calendarDate=" + day
        case .heartRate: "/wellness-service/wellness/dailyHeartRate?date=" + day
        case .sleep: "/sleep-service/sleep/dailySleep?date=" + day
        }
    }
}

public enum GarminError: Error, Equatable, Sendable {
    case missingKey
    case unauthorized
    case rateLimited(retryAfter: TimeInterval)
    case http(Int)
    case invalidResponse
    case network

    public var message: String {
        switch self {
        case .missingKey: "Add your Garmin Personal API key"
        case .unauthorized: "Garmin rejected the API key"
        case .rateLimited: "Garmin asked to slow down"
        case .http(let status): "Garmin returned HTTP \(status)"
        case .invalidResponse: "Unexpected response from Garmin"
        case .network: "Can't reach Garmin"
        }
    }
}

public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// URLSession transport that never follows redirects, so credentials only go to Garmin's host.
public final class URLSessionTransport: NSObject, HTTPTransport, URLSessionTaskDelegate, @unchecked Sendable {
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    public override init() {}

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw GarminError.invalidResponse }
        return (data, http)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask,
                           willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

/// Garmin's "slow down" deadline for one key, shared by everything that sends requests with
/// it (menu bar refresh, yesterday's fallback, sleep and the history fetch). It is set when
/// the 429 arrives and only ever extended, and every request checks it before going out.
public actor RateLimitGate {
    private let clock: @Sendable () -> Date
    public private(set) var deadline: Date?

    public init(clock: @escaping @Sendable () -> Date = { Date() }) { self.clock = clock }

    /// Seconds still to wait, or nil when requests may go out.
    public func remaining() -> TimeInterval? {
        guard let deadline else { return nil }
        let wait = deadline.timeIntervalSince(clock())
        return wait > 0 ? wait : nil
    }

    /// Records a 429 received now; keeps the later of the old and new deadlines.
    @discardableResult
    public func limit(retryAfter: TimeInterval) -> Date {
        let next = clock().addingTimeInterval(retryAfter)
        deadline = max(deadline ?? next, next)
        return deadline!
    }

    /// For a different key (it may be another account with its own limit).
    public func reset() { deadline = nil }
}

public actor GarminClient {
    public static let host = URL(string: "https://personal.connectapi.garmin.com")!
    static let tokenPath = "/personalapitoken-service/personal-api/personal-api-key/token"

    private let key: String
    private let transport: HTTPTransport
    private let gate: RateLimitGate
    private var token: String?
    private var pendingToken: Task<String, Error>?

    public init(key: String, transport: HTTPTransport = URLSessionTransport(),
                gate: RateLimitGate = RateLimitGate()) {
        self.key = key
        self.transport = transport
        self.gate = gate
    }

    /// Returns the raw JSON body, or `nil` when Garmin has no record for that day.
    public func read(_ endpoint: Endpoint, day: String) async throws -> Data? {
        guard day.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil else {
            throw GarminError.invalidResponse
        }
        let used = try await bearer()
        var (data, response) = try await get(endpoint.path(day), token: used)
        if response.statusCode == 401 {
            // A concurrent request may already have renewed it; only drop the token we used.
            if token == used { token = nil }
            (data, response) = try await get(endpoint.path(day), token: try await bearer())
        }
        if response.statusCode == 204 || response.statusCode == 404 { return nil }
        try check(response)
        guard let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else {
            throw GarminError.invalidResponse
        }
        if object is NSNull { return nil }
        guard let dict = object as? JSONObject else { throw GarminError.invalidResponse }
        if let date = dict["calendarDate"] as? String, date != day { throw GarminError.invalidResponse }
        return data
    }

    private func bearer() async throws -> String {
        if let token { return token }
        if let pendingToken { return try await pendingToken.value }
        let task = Task { try await self.exchange() }
        pendingToken = task
        defer { pendingToken = nil }
        let value = try await task.value
        token = value
        return value
    }

    private func exchange() async throws -> String {
        var request = URLRequest(url: Self.host.appendingPathComponent(Self.tokenPath))
        request.httpMethod = "POST"
        request.setValue("ApiKey " + key, forHTTPHeaderField: "Authorization")
        let (data, response) = try await send(request)
        if [400, 401, 403].contains(response.statusCode) { throw GarminError.unauthorized }
        try check(response)
        return try Self.parseToken(data)
    }

    static func parseToken(_ data: Data) throws -> String {
        let body = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        var value: String? = body
        if body.hasPrefix("{") || body.hasPrefix("\"") {
            let json = try? JSONSerialization.jsonObject(with: Data(body.utf8), options: [.fragmentsAllowed])
            if let string = json as? String {
                value = string
            } else if let dict = json as? JSONObject {
                value = (dict["access_token"] ?? dict["accessToken"]) as? String
            } else {
                value = nil
            }
        }
        guard let value, value.range(of: #"^[\w.+/=~-]+$"#, options: .regularExpression) != nil else {
            throw GarminError.invalidResponse
        }
        return value
    }

    private func get(_ path: String, token: String) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: Self.host) else { throw GarminError.invalidResponse }
        var request = URLRequest(url: url)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return try await send(request)
    }

    private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        // Nothing goes out while Garmin has asked any requester using this key to wait.
        if let wait = await gate.remaining() { throw GarminError.rateLimited(retryAfter: wait) }
        let result: (Data, HTTPURLResponse)
        do {
            result = try await transport.send(request)
        } catch let error as GarminError {
            throw error
        } catch {
            // Never surface the underlying error: it can echo request details.
            throw GarminError.network
        }
        if result.1.statusCode == 429 {
            // Counted from when the answer arrived, not from when the refresh began.
            await gate.limit(retryAfter: Self.retryAfter(result.1, now: Date()))
        }
        return result
    }

    private func check(_ response: HTTPURLResponse) throws {
        switch response.statusCode {
        case 200..<300: return
        case 401, 403: throw GarminError.unauthorized
        case 429: throw GarminError.rateLimited(retryAfter: Self.retryAfter(response, now: Date()))
        default: throw GarminError.http(response.statusCode)
        }
    }

    static func retryAfter(_ response: HTTPURLResponse, now: Date) -> TimeInterval {
        let fallback: TimeInterval = 15 * 60
        guard let header = response.value(forHTTPHeaderField: "Retry-After") else { return fallback }
        if let seconds = TimeInterval(header.trimmingCharacters(in: .whitespaces)) {
            return max(60, seconds)
        }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        if let date = f.date(from: header) { return max(60, date.timeIntervalSince(now)) }
        return fallback
    }
}

/// Development transport that serves `daily.json`, `heart_rate.json` and `sleep.json` from a
/// folder (missing files are "no record"). A dated file such as `daily-2026-11-27.json` is
/// preferred for that day, so history and baselines can vary. Enabled with
/// `GARMIN_STATS_FIXTURE_DIR`; it never touches the network or the saved key.
public final class FixtureTransport: HTTPTransport, @unchecked Sendable {
    public static let environmentKey = "GARMIN_STATS_FIXTURE_DIR"
    let directory: URL

    public init(directory: URL) { self.directory = directory }

    public static func fromEnvironment() -> FixtureTransport? {
        ProcessInfo.processInfo.environment[environmentKey].map {
            FixtureTransport(directory: URL(fileURLWithPath: $0, isDirectory: true))
        }
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        let path = url.path
        let file: String? =
            path.hasSuffix("/token") ? nil
            : path.contains("usersummary") ? "daily.json"
            : path.contains("dailyHeartRate") ? "heart_rate.json"
            : path.contains("dailySleep") ? "sleep.json" : ""
        func reply(_ status: Int, _ data: Data) -> (Data, HTTPURLResponse) {
            (data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
        guard let file else { return reply(200, Data("fixture-token".utf8)) }
        guard !file.isEmpty else { return reply(204, Data()) }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let day = query.first { $0.name == "calendarDate" || $0.name == "date" }?.value
        let stem = String(file.dropLast(".json".count))
        let candidates = (day.map { ["\(stem)-\($0).json"] } ?? []) + [file]
        for name in candidates {
            if let data = try? Data(contentsOf: directory.appendingPathComponent(name)) {
                return reply(200, data)
            }
        }
        return reply(204, Data())
    }
}
