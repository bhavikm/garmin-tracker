import Foundation

/// Stores the Garmin Personal API key in the login keychain.
///
/// It goes through Apple's `/usr/bin/security` tool, so the item's access list trusts that
/// stable system binary rather than this ad-hoc signed app; rebuilding the app does not
/// trigger keychain prompts. The key is sent on stdin, never on a command line.
public struct KeyStore: Sendable {
    public static let service = "org.garmin-tracker.menubar"
    public static let account = "garmin-personal-api-key"
    let tool = "/usr/bin/security"
    let service: String

    public init(service: String = KeyStore.service) {
        self.service = service
    }

    public enum Failure: Error { case invalidKey, keychain(Int32) }

    /// Rejects whitespace and quoting characters before the value reaches `security -i`.
    public static func isPlausible(_ key: String) -> Bool {
        key.count >= 8 && key.count <= 4096
            && key.range(of: #"^[\x21-\x7E]+$"#, options: .regularExpression) != nil
            && !key.contains("\"") && !key.contains("\\") && !key.contains("'")
    }

    /// `security` exits with this when the item does not exist.
    static let notFound: Int32 = 44

    public enum Lookup: Equatable, Sendable {
        case found(String)
        case missing
        /// The keychain could not be read (e.g. locked); says nothing about the key.
        case unavailable
    }

    public func lookup() -> Lookup {
        let result = run(["find-generic-password", "-s", service, "-a", Self.account, "-w"])
        if result.status == Self.notFound { return .missing }
        guard result.status == 0 else { return .unavailable }
        let key = result.output.trimmingCharacters(in: .whitespacesAndNewlines)
        return key.isEmpty ? .missing : .found(key)
    }

    public func read() -> String? {
        if case .found(let key) = lookup() { return key }
        return nil
    }

    /// False only when the keychain shows that `key` was removed or replaced; an unreadable
    /// keychain is not treated as a change.
    public func stillHolds(_ key: String) -> Bool {
        switch lookup() {
        case .found(let saved): saved == key
        case .missing: false
        case .unavailable: true
        }
    }

    public func save(_ key: String) throws {
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isPlausible(key) else { throw Failure.invalidKey }
        let command = "add-generic-password -U -s \"\(service)\" -a \"\(Self.account)\" "
            + "-l \"Garmin Stats menu bar\" -w \"\(key)\"\n"
        let result = run(["-i"], input: command)
        guard result.status == 0, read() == key else { throw Failure.keychain(result.status) }
    }

    /// True when no key is saved afterwards (also when there was none).
    @discardableResult
    public func delete() -> Bool {
        let status = run(["delete-generic-password", "-s", service, "-a", Self.account]).status
        return status == 0 || status == Self.notFound
    }

    private func run(_ arguments: [String], input: String? = nil) -> (status: Int32, output: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        let stdout = Pipe(), stdin = Pipe()
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        process.standardInput = input == nil ? FileHandle.nullDevice : stdin
        do { try process.run() } catch { return (-1, "") }
        if let input {
            stdin.fileHandleForWriting.write(Data(input.utf8))
            try? stdin.fileHandleForWriting.close()
        }
        let data = stdout.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }
}
