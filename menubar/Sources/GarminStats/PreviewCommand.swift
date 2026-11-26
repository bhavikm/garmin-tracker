import AppKit
import GarminStatsCore

/// Developer check: draws the status item image as the menu bar would tint it, on light
/// and dark backgrounds, for icon/text/no-key variants. Usually run with fixture data.
enum PreviewCommand {
    static func run(path: String) async -> Int32 {
        let fixture = FixtureTransport.fromEnvironment()
        let key = fixture == nil ? KeyStore().read() : "fixture"
        let prefs = Preferences.load(AppController.defaults)
        let state = await StatsService(transport: fixture ?? URLSessionTransport())
            .refresh(key: key, builder: AppController.builder(prefs), force: true)
        var textOnly = prefs
        textOnly.showIcons = false
        var failed = state
        failed.error = .network
        let now = Date()
        var live = LiveHeartRateSession(start: now, minutes: 15)
        live.receive(HeartRateSample(bpm: 74, contact: true), at: now)
        var searching = LiveHeartRateSession(start: now, minutes: 15)
        searching.found(name: nil, at: now)
        return await MainActor.run { [textOnly, failed, live, searching] in
            let variants = [
                AppController.segments(prefs: prefs, state: state, hasKey: key != nil),
                AppController.segments(prefs: textOnly, state: state, hasKey: key != nil),
                AppController.segments(prefs: prefs, state: failed, hasKey: key != nil),
                AppController.segments(prefs: prefs, state: ServiceState(), hasKey: false),
                AppController.segments(prefs: prefs, state: state, hasKey: key != nil, live: live, now: now),
                AppController.segments(prefs: textOnly, state: state, hasKey: key != nil, live: live, now: now),
                AppController.segments(prefs: prefs, state: ServiceState(), hasKey: false, live: searching, now: now),
            ].map(StatusImage.make)
            let rowHeight: CGFloat = 24, pad: CGFloat = 10
            let width = (variants.map(\.size.width).max() ?? 100) + 2 * pad
            let size = NSSize(width: width * 2, height: rowHeight * CGFloat(variants.count))
            let canvas = NSImage(size: size, flipped: true) { _ in
                for (column, (background, ink)) in [(NSColor(white: 0.93, alpha: 1), NSColor.black),
                                                     (NSColor(white: 0.17, alpha: 1), NSColor.white)].enumerated() {
                    for (row, image) in variants.enumerated() {
                        let cell = NSRect(x: CGFloat(column) * width, y: CGFloat(row) * rowHeight,
                                          width: width, height: rowHeight)
                        background.setFill()
                        cell.fill()
                        let tinted = NSImage(size: image.size, flipped: false) { rect in
                            image.draw(in: rect)
                            ink.set()
                            rect.fill(using: .sourceAtop)
                            return true
                        }
                        tinted.draw(in: NSRect(x: cell.minX + pad, y: cell.minY + (rowHeight - image.size.height) / 2,
                                               width: image.size.width, height: image.size.height))
                    }
                }
                return true
            }
            guard let tiff = canvas.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { return 1 }
            do { try png.write(to: URL(fileURLWithPath: path)) } catch { return 1 }
            print(path)
            return 0
        }
    }
}
