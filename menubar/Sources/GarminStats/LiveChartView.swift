import AppKit
import GarminStatsCore

/// Heart-rate line for a live session, drawn inside the menu. Gaps longer than
/// `breakAfter` are left as breaks rather than joined.
final class LiveChartView: NSView {
    static let size = NSSize(width: 330, height: 76)
    static let breakAfter: TimeInterval = 10

    var points: [LivePoint] = [] { didSet { needsDisplay = true } }
    var start = Date() { didSet { needsDisplay = true } }
    var end = Date() { didSet { needsDisplay = true } }

    override init(frame: NSRect) {
        super.init(frame: NSRect(origin: frame.origin, size: Self.size))
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func draw(_ dirtyRect: NSRect) {
        let plot = bounds.insetBy(dx: 0, dy: 8).offsetBy(dx: 0, dy: 0)
        let area = NSRect(x: plot.minX + 48, y: plot.minY, width: plot.width - 48 - 18, height: plot.height)
        let small: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular),
            .foregroundColor: NSColor.tertiaryLabelColor,
        ]
        guard let low = points.map(\.bpm).min(), let high = points.map(\.bpm).max() else {
            NSAttributedString(string: "Waiting for readings…", attributes: small)
                .draw(at: NSPoint(x: area.minX, y: area.midY - 7))
            return
        }
        // Pad the range so a steady reading is a flat line in the middle, not an edge.
        let padding = max(5, Double(20 - (high - low)) / 2)
        let lo = Double(low) - padding, hi = Double(high) + padding
        let span = max(end.timeIntervalSince(start), 1)
        func point(_ p: LivePoint) -> NSPoint {
            NSPoint(x: area.minX + area.width * CGFloat(p.at.timeIntervalSince(start) / span),
                    y: area.minY + area.height * CGFloat((Double(p.bpm) - lo) / (hi - lo)))
        }

        NSColor.separatorColor.setStroke()
        for y in [area.minY, area.maxY] {
            let rule = NSBezierPath()
            rule.move(to: NSPoint(x: area.minX, y: y))
            rule.line(to: NSPoint(x: area.maxX, y: y))
            rule.lineWidth = 0.5
            rule.stroke()
        }
        NSAttributedString(string: "\(high)", attributes: small)
            .draw(at: NSPoint(x: plot.minX + 14, y: area.minY + area.height * CGFloat((Double(high) - lo) / (hi - lo)) - 7))
        NSAttributedString(string: "\(low)", attributes: small)
            .draw(at: NSPoint(x: plot.minX + 14, y: area.minY + area.height * CGFloat((Double(low) - lo) / (hi - lo)) - 7))

        let line = NSBezierPath()
        line.lineWidth = 1.5
        line.lineJoinStyle = .round
        var previous: LivePoint?
        for p in points {
            if let previous, p.at.timeIntervalSince(previous.at) <= Self.breakAfter {
                line.line(to: point(p))
            } else {
                line.move(to: point(p))
            }
            previous = p
        }
        NSColor.systemRed.setStroke()
        line.stroke()
        if let last = points.last {
            NSColor.systemRed.setFill()
            let dot = point(last)
            NSBezierPath(ovalIn: NSRect(x: dot.x - 2.5, y: dot.y - 2.5, width: 5, height: 5)).fill()
        }
    }
}
