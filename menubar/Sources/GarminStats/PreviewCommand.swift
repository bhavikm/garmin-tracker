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
            // Docs image: the status item in a menu bar strip beside a few system items and
            // the clock, at 2x so it stays sharp on high-resolution screens.
            for (suffix, background, ink) in [("light", NSColor(white: 0.93, alpha: 1), NSColor.black),
                                              ("dark", NSColor(white: 0.17, alpha: 1), NSColor.white)] {
                let tint = { (image: NSImage) in
                    NSImage(size: image.size, flipped: false) { rect in
                        image.draw(in: rect)
                        ink.set()
                        rect.fill(using: .sourceAtop)
                        return true
                    }
                }
                let system = ["battery.75percent", "wifi", "magnifyingglass", "switch.2"].compactMap {
                    NSImage(systemSymbolName: $0, accessibilityDescription: nil)?
                        .withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
                }
                let clock = DateFormatter()
                clock.dateFormat = "EEE d MMM  h:mm a"
                let time = NSAttributedString(string: clock.string(from: now), attributes: [
                    .font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: ink])
                let items = [tint(variants[0])] + system.map(tint)
                let barHeight: CGFloat = 24, margin: CGFloat = 16, gap: CGFloat = 16
                let width = margin * 2 + items.map(\.size.width).reduce(0, +)
                    + gap * CGFloat(items.count) + ceil(time.size().width)
                guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(width * 2),
                                                 pixelsHigh: Int(barHeight * 2), bitsPerSample: 8,
                                                 samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                 colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
                else { return 1 }
                rep.size = NSSize(width: width, height: barHeight)
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                background.setFill()
                NSRect(x: 0, y: 0, width: width, height: barHeight).fill()
                var x = margin
                for item in items {
                    item.draw(in: NSRect(x: x, y: (barHeight - item.size.height) / 2,
                                         width: item.size.width, height: item.size.height))
                    x += item.size.width + gap
                }
                time.draw(at: NSPoint(x: x, y: (barHeight - time.size().height) / 2))
                NSGraphicsContext.restoreGraphicsState()
                guard let data = rep.representation(using: .png, properties: [:]) else { return 1 }
                let output = path.replacingOccurrences(of: ".png", with: "-bar-\(suffix).png")
                try? data.write(to: URL(fileURLWithPath: output))
                print(output)
            }
            // Live chart with a synthetic 10-minute session: warm-up, two efforts, cool-down
            // and a 30-second signal dropout (drawn as a gap, never bridged).
            let chart = LiveChartView(frame: .zero)
            var points: [LivePoint] = []
            for second in stride(from: 0, to: 600, by: 1) where !(300..<330).contains(second) {
                let t = Double(second)
                let warmUp = 45 * min(1, t / 150)
                let efforts = 22 * exp(-pow((t - 220) / 45, 2)) + 26 * exp(-pow((t - 420) / 50, 2))
                let coolDown = t > 480 ? -35 * (t - 480) / 120 : 0
                let wobble = 2.5 * sin(t / 9) + 1.5 * sin(t / 23)
                let bpm = Int((78 + warmUp + efforts + coolDown + wobble).rounded())
                points.append(LivePoint(at: now.addingTimeInterval(t), bpm: bpm))
            }
            chart.points = points
            chart.start = now
            chart.end = now.addingTimeInterval(600)
            for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                chart.appearance = NSAppearance(named: appearance)
                let output = path.replacingOccurrences(of: ".png", with: "-chart-\(suffix).png")
                guard let bitmap = chart.bitmapImageRepForCachingDisplay(in: chart.bounds) else { return 1 }
                chart.appearance!.performAsCurrentDrawingAppearance {
                    chart.cacheDisplay(in: chart.bounds, to: bitmap)
                }
                let framed = NSImage(size: chart.bounds.size)
                framed.lockFocus()
                (appearance == .aqua ? NSColor(white: 0.97, alpha: 1) : NSColor(white: 0.16, alpha: 1)).setFill()
                chart.bounds.fill()
                bitmap.draw(in: chart.bounds, from: .zero, operation: .sourceOver, fraction: 1,
                            respectFlipped: true, hints: nil)
                framed.unlockFocus()
                guard let data = framed.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))?
                    .representation(using: .png, properties: [:]) else { return 1 }
                try? data.write(to: URL(fileURLWithPath: output))
                print(output)
                let summary = LiveSummary(points, maxHeartRate: 185)!
                print(summary.headline, "|", summary.zoneText ?? "")
            }
            // Floating window over a synthetic backdrop (the real frosted blur only renders
            // on screen, so a translucent fill stands in for it here).
            let floating = FloatingHeartRateView(frame: NSRect(origin: .zero, size: FloatingHeartRatePanel.size))
            // Steady readings (2 bpm apart) check that the min and max labels don't overlap.
            let steady = (0..<300).map { LivePoint(at: now.addingTimeInterval(Double($0)), bpm: 71 + $0 / 100 % 2 * 2) }
            for (clear, narrow) in [(false, false), (true, false), (false, true)] {
                floating.update(value: narrow ? "73" : "128", detail: narrow ? "" : "Zone 2",
                                points: narrow ? steady : points, start: now,
                                end: now.addingTimeInterval(narrow ? 300 : 600))
                floating.clear = clear
                for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                    floating.appearance = NSAppearance(named: appearance)
                    let size = floating.bounds.size
                    guard let bitmap = floating.bitmapImageRepForCachingDisplay(in: floating.bounds) else { return 1 }
                    floating.appearance!.performAsCurrentDrawingAppearance {
                        floating.cacheDisplay(in: floating.bounds, to: bitmap)
                    }
                    let canvas = NSRect(origin: .zero, size: NSSize(width: size.width + 40, height: size.height + 40))
                    let framed = NSImage(size: canvas.size)
                    framed.lockFocus()
                    NSGradient(colors: [NSColor(red: 0.20, green: 0.35, blue: 0.55, alpha: 1),
                                        NSColor(red: 0.75, green: 0.55, blue: 0.45, alpha: 1)])?
                        .draw(in: canvas, angle: 30)
                    let panel = NSRect(x: 20, y: 20, width: size.width, height: size.height)
                    if !clear {
                        (appearance == .aqua ? NSColor(white: 0.96, alpha: 0.72) : NSColor(white: 0.12, alpha: 0.72)).setFill()
                        NSBezierPath(roundedRect: panel, xRadius: 16, yRadius: 16).fill()
                    }
                    bitmap.draw(in: panel, from: .zero, operation: .sourceOver, fraction: 1,
                                respectFlipped: true, hints: nil)
                    framed.unlockFocus()
                    let output = path.replacingOccurrences(
                        of: ".png", with: "-floating-\(narrow ? "steady" : clear ? "clear" : "frosted")-\(suffix).png")
                    guard let data = framed.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))?
                        .representation(using: .png, properties: [:]) else { return 1 }
                    try? data.write(to: URL(fileURLWithPath: output))
                    print(output)
                }
            }
            return 0
        }
    }
}
