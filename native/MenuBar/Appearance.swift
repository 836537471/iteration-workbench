import AppKit

enum PanelStyle {
    static let width: CGFloat = 448
    static var size: NSSize { NSSize(width: width, height: min(680, (NSScreen.main?.visibleFrame.height ?? 800) - 48)) }
    static let blue = adaptive(0x2469D8, 0x94BCFF)
    static let teal = adaptive(0x287F76, 0x85CDBE)
    static let violet = adaptive(0x626E93, 0xB1BDDE)
    static let amber = adaptive(0x986218, 0xF2C678)
    static let red = adaptive(0xC43D3D, 0xF28B82)
    static let ink = adaptive(0x203646, 0xF2F6FA)
    static let base = adaptive(0xE7F0F6, 0x1B2D3B)

    static func rgb(_ value: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: alpha)
    }
    static func adaptive(_ light: UInt32, _ dark: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in rgb(appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light) }
    }
}

// Give the popover a stable fitting size even when stack views hide the search
// controls. Otherwise AppKit can derive the detail width from a small button.
final class PanelRootView: NSView {
    override var intrinsicContentSize: NSSize { PanelStyle.size }
    override var fittingSize: NSSize { PanelStyle.size }

    init(content: NSView) {
        super.init(frame: NSRect(origin: .zero, size: PanelStyle.size))
        wantsLayer = true; layer?.cornerRadius = 24; layer?.masksToBounds = true
        widthAnchor.constraint(equalToConstant: PanelStyle.width).isActive = true
        // Keep a constant on the visible stack itself. Hiding arranged search
        // fields detaches their width constraints, so they cannot size a panel.
        content.widthAnchor.constraint(equalToConstant: PanelStyle.width - 32).isActive = true
        let light = ColorLightView(fillsBase: true); addSubview(light); pin(light, inside: self)
        let host = NSView()
        #if HAS_MACOS26_GLASS
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView()
            glass.style = .regular; glass.cornerRadius = 24
            glass.tintColor = PanelStyle.blue.withAlphaComponent(0.035)
            glass.contentView = host; addSubview(glass); pin(glass, inside: self)
        } else {
            let glass = NSVisualEffectView()
            glass.material = .popover; glass.blendingMode = .behindWindow; glass.state = .active
            addSubview(glass); pin(glass, inside: self)
            glass.addSubview(host); pin(host, inside: glass)
        }
        #else
        let glass = NSVisualEffectView()
        glass.material = .popover; glass.blendingMode = .behindWindow; glass.state = .active
        addSubview(glass); pin(glass, inside: self)
        glass.addSubview(host); pin(host, inside: glass)
        #endif
        // These color lights are vector fills, with no images, animation, or
        // separate blur passes. They remain visible through the glass content.
        let tint = ColorLightView(); host.addSubview(tint); pin(tint, inside: host)
        host.addSubview(content); pin(content, inside: host, inset: 16)
    }
    required init?(coder: NSCoder) { fatalError() }
}

final class ColorLightView: NSView {
    let fillsBase: Bool
    init(fillsBase: Bool = false) { self.fillsBase = fillsBase; super.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError() }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func draw(_ dirtyRect: NSRect) {
        if fillsBase { PanelStyle.base.setFill(); bounds.fill() }
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency else { return }
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let lights: [(NSColor, NSPoint, CGFloat)] = [
            (PanelStyle.blue, NSPoint(x: bounds.width * 0.05, y: bounds.height), 340),
            (PanelStyle.teal, NSPoint(x: bounds.width, y: bounds.height * 0.12), 300),
        ]
        for (color, center, radius) in lights {
            NSGradient(starting: color.withAlphaComponent(dark ? 0.12 : 0.10), ending: color.withAlphaComponent(0))?
                .draw(fromCenter: center, radius: 0, toCenter: center, radius: radius, options: [])
        }
    }
}

final class FrostedSurface: NSView {
    let accent: NSColor
    let prominent: Bool
    init(_ body: NSView, accent: NSColor = PanelStyle.blue, inset: CGFloat = 14, prominent: Bool = false) {
        self.accent = accent; self.prominent = prominent
        super.init(frame: .zero)
        addSubview(body); pin(body, inside: self, inset: inset)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 1, dy: 2)
        let path = NSBezierPath(roundedRect: rect, xRadius: prominent ? 18 : 12, yRadius: prominent ? 18 : 12)
        let opaque = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        NSGraphicsContext.saveGraphicsState()
        if prominent && !opaque {
            let shadow = NSShadow(); shadow.shadowColor = PanelStyle.rgb(0x102D47, alpha: dark ? 0.20 : 0.09)
            shadow.shadowBlurRadius = 8; shadow.shadowOffset = NSSize(width: 0, height: -3); shadow.set()
        }
        let base = dark ? PanelStyle.rgb(0x243C4C) : NSColor.white
        base.withAlphaComponent(opaque ? 1 : prominent ? 0.76 : 0.40).setFill(); path.fill()
        NSGraphicsContext.restoreGraphicsState()
        if !opaque {
            NSGradient(starting: accent.withAlphaComponent(dark ? 0.025 : 0.015), ending: NSColor.white.withAlphaComponent(dark ? 0.055 : 0.28))?.draw(in: path, angle: 90)
        }
        (dark ? NSColor.white.withAlphaComponent(prominent ? 0.22 : 0.12) : NSColor.white.withAlphaComponent(0.88)).setStroke()
        path.lineWidth = 0.8; path.stroke()
        if prominent {
            let edge = NSBezierPath(); edge.move(to: NSPoint(x: 20, y: rect.maxY - 0.5)); edge.line(to: NSPoint(x: bounds.width - 20, y: rect.maxY - 0.5))
            NSColor.white.withAlphaComponent(dark ? 0.22 : 0.80).setStroke(); edge.lineWidth = 0.6; edge.stroke()
        }
    }
}

final class ColorBadge: NSView {
    let color: NSColor
    init(_ title: String, color: NSColor, size: CGFloat = 10, maxWidth: CGFloat? = nil) {
        self.color = color; super.init(frame: .zero)
        let label = text(title, size: size, weight: .medium, color: color)
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.toolTip = title; toolTip = title
        addSubview(label); label.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -4),
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        if let maxWidth { widthAnchor.constraint(lessThanOrEqualToConstant: maxWidth).isActive = true }
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        color.withAlphaComponent(0.11).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
    }
}

func symbol(_ name: String, color: NSColor, size: CGFloat = 16) -> NSImageView {
    let image = NSImageView(image: NSImage(systemSymbolName: name, accessibilityDescription: nil) ?? NSImage())
    image.contentTintColor = color
    image.widthAnchor.constraint(equalToConstant: size).isActive = true
    image.heightAnchor.constraint(equalToConstant: size).isActive = true
    return image
}

func fillWidth(_ body: NSStackView) {
    for child in body.arrangedSubviews { child.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true }
}
