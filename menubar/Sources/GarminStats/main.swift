import AppKit
import GarminStatsCore

let arguments = CommandLine.arguments

if arguments.contains("--help") {
    print("""
    Garmin Stats menu bar app.
      (no arguments)  Run in the menu bar.
      --print         Fetch once with the saved key and print the menu bar text and details.
                      Add --baselines to fill the history cache and print personal baselines,
                      or --day YYYY-MM-DD to show a past day.
      --set-key       Read a Personal API key from stdin and save it in the login keychain.
      --delete-key    Remove the saved key.
    """)
    exit(0)
}

/// Saves a key; past days cached for a different key are deleted (they may be another account's).
func saveKey(_ text: String) {
    let previous = KeyStore().read()
    do { try KeyStore().save(text) } catch {
        fputs("Key not saved: it looks invalid or the keychain refused it.\n", stderr)
        exit(1)
    }
    if KeyStore().read() != previous { HistoryStore().delete() }
}

if arguments.contains("--set-key") {
    if isatty(STDIN_FILENO) != 0 {
        // getpass keeps the key off the screen and out of shell history.
        guard let raw = getpass("Garmin Personal API key (hidden): ") else { exit(1) }
        saveKey(String(cString: raw))
    } else {
        saveKey(String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self))
    }
    print("Saved in the login keychain.")
    exit(0)
}

if arguments.contains("--delete-key") {
    KeyStore().delete()
    HistoryStore().delete()
    print("Removed the key and the cached past days.")
    exit(0)
}

if let index = arguments.firstIndex(of: "--render-preview"), index + 1 < arguments.count {
    let path = arguments[index + 1]
    Task { exit(await PreviewCommand.run(path: path)) }
    dispatchMain()
}

if arguments.contains("--print") {
    Task {
        exit(await PrintCommand.run())
    }
    dispatchMain()
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let controller = AppController()
    app.delegate = controller
    app.setActivationPolicy(.accessory)
    app.run()
}
