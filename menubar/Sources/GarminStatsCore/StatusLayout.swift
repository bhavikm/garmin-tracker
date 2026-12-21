import Foundation

/// All dimensions are in screen points. The status item grows leftward from
/// the item to its right, even when macOS has hidden it behind the notch.
public enum StatusLayout {
    public static func imageBudget(rightEdge: CGFloat, safeLeft: CGFloat) -> CGFloat {
        // AppKit pads the image by eight points on each side. On a notched
        // MacBook, WindowServer hides items within 20 points of the safe edge.
        let padding: CGFloat = 2 * 8
        let clearance: CGFloat = 20
        return max(0, floor(rightEdge - safeLeft) - padding - clearance)
    }

    /// Keep live readings and the stale-data warning when only a subset fits.
    /// This changes the presentation only, never the user's saved selection.
    public static func reduced(_ parts: [(String?, String)], liveSymbol: String) -> [(String?, String)] {
        guard parts.count > 1 else { return [] }
        let index = parts.indices.last {
            let (symbol, text) = parts[$0]
            return symbol != liveSymbol && !text.hasPrefix("Live ") && symbol != "exclamationmark.triangle"
        }
        guard let index else { return [] }
        var result = parts
        result.remove(at: index)
        return result
    }
}
