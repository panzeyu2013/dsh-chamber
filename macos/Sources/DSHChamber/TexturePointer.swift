import AppKit
import QuartzCore

// Coordinates are CSS pixels relative to the screen. Only the local panel
// receives these drawing primitives. They never target an OS input device.
struct TexturePointer {
    let tip: CGRect
    let rings: [(CGRect, Float)]
    let trace: (CGPoint, CGPoint)?

    init?(_ value: AnyCodable?) {
        typealias Fields = [String: AnyCodable]
        func point(_ fields: Fields, _ xKey: String = "x", _ yKey: String = "y") -> CGPoint? {
            guard let x = BrowserIPCPayload.double(fields[xKey]), abs(x) <= 32768,
                let y = BrowserIPCPayload.double(fields[yKey]), abs(y) <= 32768
            else { return nil }
            return CGPoint(x: x, y: y)
        }
        func box(_ fields: Fields) -> CGRect? {
            guard let origin = point(fields),
                let size = BrowserIPCPayload.double(fields["size"]), size > 0, size <= 64
            else { return nil }
            return CGRect(origin: origin, size: CGSize(width: size, height: size))
        }
        guard let fields = BrowserIPCPayload.object(value), let tip = box(fields),
            case .array(let rawRings) = fields["rings"], rawRings.count <= 2
        else { return nil }
        self.tip = tip
        var rings: [(CGRect, Float)] = []
        for raw in rawRings {
            guard let ring = BrowserIPCPayload.object(raw), let rect = box(ring),
                let opacity = BrowserIPCPayload.double(ring["opacity"]), (0...1).contains(opacity)
            else { return nil }
            rings.append((rect, Float(opacity)))
        }
        self.rings = rings
        if let raw = fields["trace"] {
            guard let line = BrowserIPCPayload.object(raw), let start = point(line),
                let end = point(line, "toX", "toY")
            else { return nil }
            trace = (start, end)
        } else {
            trace = nil
        }
    }
}

// The upstream animation supplies the pose, including both click ripples.
// Reuse one set of layers and let the panel's own mask and z order clip them.
final class TexturePointerLayers {
    let root = CALayer()
    private let tip = CAShapeLayer()
    private let trace = CAShapeLayer()
    private let rings = [CAShapeLayer(), CAShapeLayer()]

    init() {
        let blue = CGColor(red: 0.19, green: 0.43, blue: 0.88, alpha: 1)
        for layer in [trace] + rings {
            layer.fillColor = nil
            layer.strokeColor = blue
            root.addSublayer(layer)
        }
        tip.fillColor = blue
        tip.strokeColor = CGColor(gray: 1, alpha: 1)
        tip.lineJoin = .round
        root.addSublayer(tip)
    }

    func show(_ pointer: TexturePointer, in panel: CALayer, scale: CGFloat) {
        let transform = CGAffineTransform(scaleX: scale, y: scale)
        if root.superlayer == nil { panel.addSublayer(root) }
        root.frame = panel.bounds
        root.isHidden = false
        for (index, ring) in rings.enumerated() {
            ring.isHidden = index >= pointer.rings.count
            if ring.isHidden { continue }
            let (rect, opacity) = pointer.rings[index]
            ring.path = CGPath(ellipseIn: rect.applying(transform), transform: nil)
            ring.lineWidth = 2 * scale
            ring.opacity = opacity
        }
        trace.isHidden = pointer.trace == nil
        if let (from, to) = pointer.trace {
            let path = CGMutablePath()
            path.move(to: from.applying(transform))
            path.addLine(to: to.applying(transform))
            trace.path = path
            trace.lineWidth = 1.5 * scale
            trace.lineDashPattern = [5, 4]
        }
        let box = pointer.tip.applying(transform)
        let arrow = CGMutablePath()
        arrow.move(to: CGPoint(x: box.minX + box.width * 0.1, y: box.minY + box.height * 0.1))
        arrow.addLine(to: CGPoint(x: box.midX, y: box.maxY - box.height * 0.1))
        arrow.addLine(to: CGPoint(x: box.midX + box.width * 0.1, y: box.midY + box.height * 0.1))
        arrow.addLine(to: CGPoint(x: box.maxX - box.width * 0.1, y: box.midY))
        arrow.closeSubpath()
        tip.path = arrow
        tip.lineWidth = 1.5 * scale
    }
}
