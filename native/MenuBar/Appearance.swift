import AppKit

enum PanelStyle {
    static var width: CGFloat {
        let screenWidth = NSScreen.main?.visibleFrame.width ?? 1440
        return min(1080, max(860, floor(screenWidth - 48)))
    }
    static let leftPaneWidth: CGFloat = 456
    static var size: NSSize {
        let screenHeight = NSScreen.main?.visibleFrame.height ?? 900
        return NSSize(width: width, height: min(800, floor(screenHeight - 44)))
    }
    // Stitch Precision Studio Palette (Light / Obsidian Dark)
    static let blue = adaptive(0x2563EB, 0x3B82F6)
    static let teal = adaptive(0x059669, 0x10B981)
    static let violet = adaptive(0x4F46E5, 0x818CF8)
    static let amber = adaptive(0xD97706, 0xF59E0B)
    static let red = adaptive(0xDC2626, 0xEF4444)
    static let ink = adaptive(0x0F172A, 0xF1F5F9)
    static let base = adaptive(0xEEF2F7, 0x0B101A)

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
    private var rootWidthConstraint: NSLayoutConstraint?
    private var contentWidthConstraint: NSLayoutConstraint?

    init(content: NSView) {
        let initialSize = PanelStyle.size
        super.init(frame: NSRect(origin: .zero, size: initialSize))
        wantsLayer = true; layer?.cornerRadius = 22; layer?.masksToBounds = true
        let rw = widthAnchor.constraint(equalToConstant: initialSize.width)
        rw.isActive = true
        rootWidthConstraint = rw
        let cw = content.widthAnchor.constraint(equalToConstant: initialSize.width - 32)
        cw.isActive = true
        contentWidthConstraint = cw
        let light = ColorLightView(fillsBase: true); addSubview(light); pin(light, inside: self)
        let host = NSView()
        #if HAS_MACOS26_GLASS
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView()
            glass.style = .regular; glass.cornerRadius = 22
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
        let tint = ColorLightView(); host.addSubview(tint); pin(tint, inside: host)
        host.addSubview(content); pin(content, inside: host, inset: 16)
    }

    func syncWidth() {
        let w = PanelStyle.width
        rootWidthConstraint?.constant = w
        contentWidthConstraint?.constant = w - 32
    }
    required init?(coder: NSCoder) { fatalError() }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, let key = event.charactersIgnoringModifiers?.lowercased() {
            switch key {
            case "c":
                if NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: self) { return true }
            case "v":
                if NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: self) { return true }
            case "x":
                if NSApp.sendAction(#selector(NSText.cut(_:)), to: nil, from: self) { return true }
            case "a":
                if NSApp.sendAction(#selector(NSResponder.selectAll(_:)), to: nil, from: self) { return true }
            case "z":
                if NSApp.sendAction(Selector(("undo:")), to: nil, from: self) { return true }
            default:
                break
            }
        } else if flags == [.command, .shift], event.charactersIgnoringModifiers?.lowercased() == "z" {
            if NSApp.sendAction(Selector(("redo:")), to: nil, from: self) { return true }
        }
        return super.performKeyEquivalent(with: event)
    }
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
            (PanelStyle.blue, NSPoint(x: bounds.width * 0.08, y: bounds.height), 480),
            (PanelStyle.teal, NSPoint(x: bounds.width * 0.96, y: bounds.height * 0.16), 440),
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
    let selected: Bool
    init(_ body: NSView, accent: NSColor = PanelStyle.blue, inset: CGFloat = 14, prominent: Bool = false, selected: Bool = false) {
        self.accent = accent; self.prominent = prominent; self.selected = selected
        super.init(frame: .zero)
        addSubview(body); pin(body, inside: self, inset: inset)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let rect = bounds.insetBy(dx: 1, dy: 2)
        let path = NSBezierPath(roundedRect: rect, xRadius: prominent ? 16 : 12, yRadius: prominent ? 16 : 12)
        let opaque = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        NSGraphicsContext.saveGraphicsState()
        if prominent && !opaque {
            let shadow = NSShadow(); shadow.shadowColor = PanelStyle.rgb(0x102D47, alpha: dark ? 0.20 : 0.09)
            shadow.shadowBlurRadius = 8; shadow.shadowOffset = NSSize(width: 0, height: -3); shadow.set()
        }
        let base = dark ? PanelStyle.rgb(0x141C2B) : NSColor.white
        base.withAlphaComponent(opaque ? 1 : selected ? 0.94 : prominent ? 0.88 : 0.62).setFill(); path.fill()
        NSGraphicsContext.restoreGraphicsState()
        if !opaque {
            if selected {
                PanelStyle.blue.withAlphaComponent(dark ? 0.14 : 0.07).setFill(); path.fill()
            } else {
                NSGradient(starting: accent.withAlphaComponent(dark ? 0.035 : 0.015), ending: NSColor.white.withAlphaComponent(dark ? 0.03 : 0.25))?.draw(in: path, angle: 90)
            }
        }
        if selected {
            PanelStyle.blue.withAlphaComponent(dark ? 0.72 : 0.65).setStroke()
            path.lineWidth = 1.4; path.stroke()
        } else {
            (dark ? PanelStyle.rgb(0x94A3B8, alpha: prominent ? 0.22 : 0.13) : PanelStyle.rgb(0x0F172A, alpha: prominent ? 0.12 : 0.07)).setStroke()
            path.lineWidth = 0.9; path.stroke()
        }
        if prominent && !selected {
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
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 7, yRadius: 7)
        color.withAlphaComponent(0.14).setFill()
        path.fill()
        color.withAlphaComponent(0.28).setStroke()
        path.lineWidth = 0.6
        path.stroke()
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
