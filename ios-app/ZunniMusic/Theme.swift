import UIKit

extension Notification.Name {
    static let zmThemeChanged = Notification.Name("zmThemeChanged")
}

struct ThemePalette {
    let isDark: Bool
    let bg: UIColor
    let card: UIColor
    let text: UIColor
    let subText: UIColor
    let border: UIColor
    let accent: UIColor
    let tabBg: UIColor
    let chipBg: UIColor
    let gradTopDefault: UIColor
    let gradMid: UIColor
    let gradBottom: UIColor
    let lyricActiveBg: UIColor
    let lyricHighlight: UIColor

    static let dark = ThemePalette(
        isDark: true,
        bg: UIColor(red: 0.06, green: 0.06, blue: 0.09, alpha: 1.0),
        card: UIColor(white: 1.0, alpha: 0.08),
        text: .white,
        subText: UIColor(white: 1.0, alpha: 0.65),
        border: UIColor(white: 1.0, alpha: 0.14),
        accent: UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0),
        tabBg: UIColor(red: 0.06, green: 0.06, blue: 0.09, alpha: 1.0),
        chipBg: UIColor(white: 1.0, alpha: 0.09),
        gradTopDefault: UIColor(red: 0.26, green: 0.08, blue: 0.19, alpha: 1.0),
        gradMid: UIColor(red: 0.08, green: 0.08, blue: 0.12, alpha: 1.0),
        gradBottom: UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 1.0),
        lyricActiveBg: UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 0.18),
        lyricHighlight: UIColor(red: 1.0, green: 0.82, blue: 0.40, alpha: 1.0)
    )

    static let light = ThemePalette(
        isDark: false,
        bg: UIColor(red: 0.96, green: 0.96, blue: 0.98, alpha: 1.0),
        card: UIColor(white: 0.0, alpha: 0.05),
        text: UIColor(red: 0.09, green: 0.09, blue: 0.13, alpha: 1.0),
        subText: UIColor(red: 0.36, green: 0.36, blue: 0.42, alpha: 1.0),
        border: UIColor(white: 0.0, alpha: 0.10),
        accent: UIColor(red: 0.92, green: 0.14, blue: 0.25, alpha: 1.0),
        tabBg: UIColor(red: 0.99, green: 0.99, blue: 1.0, alpha: 1.0),
        chipBg: UIColor(white: 0.0, alpha: 0.06),
        gradTopDefault: UIColor(red: 1.0, green: 0.86, blue: 0.90, alpha: 1.0),
        gradMid: UIColor(red: 0.97, green: 0.96, blue: 0.98, alpha: 1.0),
        gradBottom: UIColor(red: 0.94, green: 0.94, blue: 0.97, alpha: 1.0),
        lyricActiveBg: UIColor(red: 0.92, green: 0.14, blue: 0.25, alpha: 0.12),
        lyricHighlight: UIColor(red: 0.86, green: 0.12, blue: 0.24, alpha: 1.0)
    )
}

final class ThemeManager {
    static let shared = ThemeManager()
    private let key = "zm_dark_mode"

    var isDarkMode: Bool {
        didSet {
            UserDefaults.standard.set(isDarkMode, forKey: key)
            NotificationCenter.default.post(name: .zmThemeChanged, object: nil)
        }
    }

    var palette: ThemePalette {
        return isDarkMode ? .dark : .light
    }

    private init() {
        if UserDefaults.standard.object(forKey: key) == nil {
            isDarkMode = true
        } else {
            isDarkMode = UserDefaults.standard.bool(forKey: key)
        }
    }
}

extension UIImage {
    /// Fast 1x1 average color extractor for dynamic ambient gradient (safe & <1ms on iPhone 6 A8).
    func averageColor() -> UIColor? {
        guard let cg = self.cgImage else { return nil }
        var bitmap = [UInt8](repeating: 0, count: 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &bitmap,
            width: 1,
            height: 1,
            bitsPerComponent: 8,
            bytesPerRow: 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .low
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let r = CGFloat(bitmap[0]) / 255.0
        let g = CGFloat(bitmap[1]) / 255.0
        let b = CGFloat(bitmap[2]) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }

    /// Tints extracted cover color appropriately for Dark or Light mode backdrop.
    func tintedBackdropColor(dark: Bool) -> UIColor? {
        guard let avg = averageColor() else { return nil }
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard avg.getHue(&h, saturation: &s, brightness: &b, alpha: &a) else { return nil }
        if dark {
            return UIColor(hue: h, saturation: min(0.75, max(0.32, s)), brightness: min(0.38, max(0.20, b * 0.65)), alpha: 1.0)
        } else {
            return UIColor(hue: h, saturation: min(0.28, max(0.10, s * 0.45)), brightness: 0.96, alpha: 1.0)
        }
    }
}

enum TabIcons {
    private static func draw(size: CGSize = CGSize(width: 24, height: 24), _ block: (CGContext) -> Void) -> UIImage {
        UIGraphicsBeginImageContextWithOptions(size, false, 0)
        if let ctx = UIGraphicsGetCurrentContext() {
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            block(ctx)
        }
        let img = UIGraphicsGetImageFromCurrentImageContext() ?? UIImage()
        UIGraphicsEndImageContext()
        return img.withRenderingMode(.alwaysTemplate)
    }

    static func nowPlaying() -> UIImage {
        return draw { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.move(to: CGPoint(x: 9, y: 17))
            ctx.addLine(to: CGPoint(x: 9, y: 6.5))
            ctx.addLine(to: CGPoint(x: 19, y: 4.5))
            ctx.addLine(to: CGPoint(x: 19, y: 15))
            ctx.strokePath()
            ctx.fillEllipse(in: CGRect(x: 4.5, y: 14.5, width: 5.5, height: 4.5))
            ctx.fillEllipse(in: CGRect(x: 14.5, y: 12.5, width: 5.5, height: 4.5))
        }
    }

    static func lyrics() -> UIImage {
        return draw { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(2.0)
            ctx.move(to: CGPoint(x: 4, y: 6.5))
            ctx.addLine(to: CGPoint(x: 20, y: 6.5))
            ctx.move(to: CGPoint(x: 4, y: 12))
            ctx.addLine(to: CGPoint(x: 16, y: 12))
            ctx.move(to: CGPoint(x: 4, y: 17.5))
            ctx.addLine(to: CGPoint(x: 12, y: 17.5))
            ctx.strokePath()
        }
    }

    static func library() -> UIImage {
        return draw { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            let rect = CGRect(x: 5, y: 6, width: 14, height: 13)
            let path = UIBezierPath(roundedRect: rect, cornerRadius: 3)
            path.stroke()
            ctx.move(to: CGPoint(x: 7.5, y: 3.5))
            ctx.addLine(to: CGPoint(x: 16.5, y: 3.5))
            ctx.strokePath()
            ctx.move(to: CGPoint(x: 9, y: 10.5))
            ctx.addLine(to: CGPoint(x: 15, y: 10.5))
            ctx.move(to: CGPoint(x: 9, y: 14.5))
            ctx.addLine(to: CGPoint(x: 13.5, y: 14.5))
            ctx.strokePath()
        }
    }

    static func settings() -> UIImage {
        return draw { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.strokeEllipse(in: CGRect(x: 8.5, y: 8.5, width: 7, height: 7))
            ctx.strokeEllipse(in: CGRect(x: 4.5, y: 4.5, width: 15, height: 15))
            for i in 0..<4 {
                let angle = CGFloat(i) * (.pi / 2)
                let x1 = 12 + cos(angle) * 7.5
                let y1 = 12 + sin(angle) * 7.5
                let x2 = 12 + cos(angle) * 10
                let y2 = 12 + sin(angle) * 10
                ctx.move(to: CGPoint(x: x1, y: y1))
                ctx.addLine(to: CGPoint(x: x2, y: y2))
            }
            ctx.strokePath()
        }
    }
}

extension UIButton {
    func enableSpringTap() {
        addTarget(self, action: #selector(zmPressDown), for: [.touchDown, .touchDragEnter])
        addTarget(self, action: #selector(zmPressUp), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
    }

    @objc private func zmPressDown() {
        UIView.animate(withDuration: 0.12, delay: 0, options: [.allowUserInteraction, .curveEaseOut], animations: {
            self.transform = CGAffineTransform(scaleX: 0.90, y: 0.90)
        }, completion: nil)
    }

    @objc private func zmPressUp() {
        UIView.animate(withDuration: 0.28, delay: 0, usingSpringWithDamping: 0.58, initialSpringVelocity: 0.6, options: [.allowUserInteraction], animations: {
            self.transform = .identity
        }, completion: nil)
    }
}
