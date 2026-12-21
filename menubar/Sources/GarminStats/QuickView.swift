import AppKit
import GarminStatsCore

/// Keep the menu items native so AppKit handles submenus, keyboard navigation,
/// highlighting and the status-item accessibility tree.
@MainActor
enum MenuText {
    nonisolated static let width: CGFloat = 354

    static func row(_ title: String, value: String, subtitle: String? = nil,
                    trend: String? = nil, width: CGFloat = width) -> NSAttributedString {
        let style = NSMutableParagraphStyle()
        style.tabStops = [NSTextTab(textAlignment: .right, location: width)]
        let text = NSMutableAttributedString(string: title + "\t", attributes: [
            .font: NSFont.menuFont(ofSize: 0), .paragraphStyle: style, .foregroundColor: NSColor.labelColor,
        ])
        text.append(NSAttributedString(string: value, attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .semibold),
            .paragraphStyle: style, .foregroundColor: NSColor.labelColor,
        ]))
        if let subtitle {
            text.append(NSAttributedString(string: "\n" + subtitle, attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular),
                .foregroundColor: NSColor.secondaryLabelColor, .paragraphStyle: style,
            ]))
            if let trend {
                text.append(NSAttributedString(string: "\t" + trend, attributes: [
                    .font: NSFont.systemFont(ofSize: 11), .paragraphStyle: style,
                    .foregroundColor: NSColor.secondaryLabelColor,
                ]))
            }
        }
        return text
    }

    static func quickView(date: String, stats: [StatKind], values: [String]) -> NSAttributedString {
        let text = NSMutableAttributedString(attributedString: row("Yesterday", value: date))
        guard !stats.isEmpty else { return text }
        let style = NSMutableParagraphStyle()
        let column = width / CGFloat(stats.count)
        style.tabStops = stats.indices.map {
            NSTextTab(textAlignment: .center, location: (CGFloat($0) + 0.5) * column)
        }
        style.paragraphSpacingBefore = 3
        // Leave room for units and localized thousands separators in a five-stat row.
        let font = NSFont.monospacedDigitSystemFont(ofSize: stats.count == 5 ? 14 : 16, weight: .semibold)
        let widest = values.map { ($0 as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        let fitted = NSFont.monospacedDigitSystemFont(
            ofSize: min(font.pointSize, font.pointSize * (column - 5) / max(1, widest)), weight: .semibold)
        text.append(NSAttributedString(string: "\n\t" + values.joined(separator: "\t"), attributes: [
            .font: fitted, .paragraphStyle: style, .foregroundColor: NSColor.labelColor,
        ]))
        let captions = style.mutableCopy() as! NSMutableParagraphStyle
        captions.paragraphSpacingBefore = 0
        text.append(NSAttributedString(string: "\n\t" + stats.map(\.headline).joined(separator: "\t"), attributes: [
            .font: NSFont.systemFont(ofSize: 11), .paragraphStyle: captions,
            .foregroundColor: NSColor.secondaryLabelColor,
        ]))
        return text
    }
}

/// One editing session for all choices. Cancel leaves the saved selection alone.
@MainActor
final class QuickViewEditor: NSObject {
    private var selection: [StatKind] = []
    private var boxes: [NSButton] = []
    private let count = NSTextField(labelWithString: "")

    func run(_ selected: [StatKind]) -> [StatKind]? {
        selection = selected
        let alert = NSAlert()
        alert.messageText = "Yesterday quick view"
        alert.informativeText = "Choose up to \(Preferences.quickViewLimit) stats in display order. Leave all unchecked to show only the Yesterday submenu."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 6
        for (index, kind) in StatKind.allCases.enumerated() {
            let box = NSButton(checkboxWithTitle: kind.dailyTitle, target: self, action: #selector(toggle(_:)))
            box.tag = index
            boxes.append(box)
            stack.addArrangedSubview(box)
        }
        let restore = NSButton(title: "Restore four defaults", target: self, action: #selector(reset))
        count.textColor = .secondaryLabelColor
        count.font = .systemFont(ofSize: 12)
        stack.addArrangedSubview(NSStackView(views: [restore, count]))
        update()
        stack.frame.size = stack.fittingSize
        alert.accessoryView = stack
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal() == .alertFirstButtonReturn ? selection : nil
    }

    @objc private func toggle(_ box: NSButton) {
        let kind = StatKind.allCases[box.tag]
        selection.removeAll { $0 == kind }
        if box.state == .on, selection.count < Preferences.quickViewLimit { selection.append(kind) }
        update()
    }

    @objc private func reset() {
        selection = Preferences.quickViewDefaults
        update()
    }

    private func update() {
        count.stringValue = "\(selection.count) of \(Preferences.quickViewLimit) selected"
        for box in boxes {
            let kind = StatKind.allCases[box.tag]
            let index = selection.firstIndex(of: kind)
            box.state = index == nil ? .off : .on
            box.title = kind.dailyTitle + (index.map { "  (\($0 + 1))" } ?? "")
            box.isEnabled = index != nil || selection.count < Preferences.quickViewLimit
        }
    }
}
