import UIKit

extension Notification.Name {
    static let zmThemeChanged = Notification.Name("zmThemeChanged")
}

struct ThemePalette {
    let isDark: Bool
    let bg: UIColor
    let surface: UIColor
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
        bg: UIColor(red: 0.05, green: 0.05, blue: 0.07, alpha: 1.0),
        surface: UIColor(red: 0.11, green: 0.11, blue: 0.14, alpha: 1.0),
        card: UIColor(white: 1.0, alpha: 0.07),
        text: .white,
        subText: UIColor(white: 1.0, alpha: 0.62),
        border: UIColor(white: 1.0, alpha: 0.13),
        accent: UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 1.0),
        tabBg: UIColor(red: 0.06, green: 0.06, blue: 0.08, alpha: 1.0),
        chipBg: UIColor(white: 1.0, alpha: 0.09),
        gradTopDefault: UIColor(red: 0.20, green: 0.09, blue: 0.16, alpha: 1.0),
        gradMid: UIColor(red: 0.07, green: 0.07, blue: 0.10, alpha: 1.0),
        gradBottom: UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 1.0),
        lyricActiveBg: UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 0.16),
        lyricHighlight: UIColor(red: 1.0, green: 0.85, blue: 0.45, alpha: 1.0)
    )

    static let light = ThemePalette(
        isDark: false,
        bg: .white,
        surface: UIColor(red: 0.96, green: 0.96, blue: 0.97, alpha: 1.0),
        card: UIColor(white: 0.0, alpha: 0.04),
        text: .black,
        subText: UIColor(red: 0.56, green: 0.56, blue: 0.58, alpha: 1.0),
        border: UIColor(red: 0.89, green: 0.89, blue: 0.91, alpha: 1.0),
        accent: UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 1.0), // Apple Music iOS 12 #FA243C
        tabBg: UIColor(red: 0.976, green: 0.976, blue: 0.984, alpha: 1.0),
        chipBg: UIColor(red: 0.93, green: 0.93, blue: 0.95, alpha: 1.0),
        gradTopDefault: UIColor(red: 0.98, green: 0.86, blue: 0.90, alpha: 1.0),
        gradMid: .white,
        gradBottom: .white,
        lyricActiveBg: UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 0.10),
        lyricHighlight: UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 1.0)
    )
}

final class ThemeManager {
    static let shared = ThemeManager()
    private let key = "zm_dark_mode_v2"

    var isDarkMode: Bool {
        didSet {
            UserDefaults.standard.set(isDarkMode, forKey: key)
            NotificationCenter.default.post(name: .zmThemeChanged, object: nil)
        }
    }

    var palette: ThemePalette {
        return isDarkMode ? .dark : .light
    }

    /// Now Playing always stays dark full-bleed BitChord-style per user preference.
    var nowPlayingPalette: ThemePalette {
        return .dark
    }

    private init() {
        // Default browse tabs to crisp Apple Music iOS 12 Light Mode
        if UserDefaults.standard.object(forKey: key) == nil {
            isDarkMode = false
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

    func tintedBackdropColor(dark: Bool) -> UIColor? {
        guard let avg = averageColor() else { return nil }
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard avg.getHue(&h, saturation: &s, brightness: &b, alpha: &a) else { return nil }
        if dark {
            // Avoid muddy olive/brown on warm pastel covers by muting yellow-green hues slightly
            let isYellowGreen = (h > 0.11 && h < 0.28)
            let satCap: CGFloat = isYellowGreen ? 0.22 : 0.48
            let sat = min(satCap, max(0.10, s * 0.62))
            let bri = min(0.24, max(0.11, b * 0.40))
            return UIColor(hue: h, saturation: sat, brightness: bri, alpha: 1.0)
        } else {
            return UIColor(hue: h, saturation: min(0.20, max(0.06, s * 0.35)), brightness: 0.96, alpha: 1.0)
        }
    }

    private static let zmAmbientCIContext = CIContext(options: [.useSoftwareRenderer: false])

    /// Pre-renders a rich Apple Music-style blurred ambient artwork image (96x96 -> saturated + Gaussian blur).
    /// Cached once per song; renders at silky 60fps on iPhone 6 A8 without expensive live GPU blur passes.
    func blurredAmbientBackdrop() -> UIImage? {
        guard let cg = self.cgImage else { return nil }
        let smallSize = CGSize(width: 96, height: 96)
        UIGraphicsBeginImageContextWithOptions(smallSize, true, 1.0)
        UIImage(cgImage: cg).draw(in: CGRect(origin: .zero, size: smallSize))
        let tiny = UIGraphicsGetImageFromCurrentImageContext()
        UIGraphicsEndImageContext()
        guard let baseTiny = tiny, let ciInput = CIImage(image: baseTiny) else { return nil }

        guard let colorFilter = CIFilter(name: "CIColorControls") else { return nil }
        colorFilter.setValue(ciInput, forKey: kCIInputImageKey)
        colorFilter.setValue(1.52, forKey: kCIInputSaturationKey)
        colorFilter.setValue(-0.10, forKey: kCIInputBrightnessKey)
        colorFilter.setValue(1.08, forKey: kCIInputContrastKey)
        guard let satImg = colorFilter.outputImage else { return nil }

        guard let blurFilter = CIFilter(name: "CIGaussianBlur") else { return nil }
        blurFilter.setValue(satImg.clampedToExtent(), forKey: kCIInputImageKey)
        blurFilter.setValue(13.0, forKey: kCIInputRadiusKey)
        guard let blurred = blurFilter.outputImage else { return nil }

        let crop = CGRect(origin: .zero, size: smallSize)
        guard let outCG = UIImage.zmAmbientCIContext.createCGImage(blurred, from: crop) else { return nil }
        return UIImage(cgImage: outCG)
    }
}

private func zmDrawIcon(size: CGSize = CGSize(width: 24, height: 24), _ block: (CGContext) -> Void) -> UIImage {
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

enum TabIcons {
    static func home() -> UIImage {
        return zmDrawIcon { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.move(to: CGPoint(x: 4, y: 11))
            ctx.addLine(to: CGPoint(x: 12, y: 4))
            ctx.addLine(to: CGPoint(x: 20, y: 11))
            ctx.strokePath()
            ctx.move(to: CGPoint(x: 6.5, y: 10.5))
            ctx.addLine(to: CGPoint(x: 6.5, y: 19.5))
            ctx.addLine(to: CGPoint(x: 17.5, y: 19.5))
            ctx.addLine(to: CGPoint(x: 17.5, y: 10.5))
            ctx.strokePath()
        }
    }

    static func library() -> UIImage {
        return zmDrawIcon { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            let rect = CGRect(x: 5, y: 6.5, width: 14, height: 13)
            UIBezierPath(roundedRect: rect, cornerRadius: 3).stroke()
            ctx.move(to: CGPoint(x: 7.5, y: 3.5))
            ctx.addLine(to: CGPoint(x: 16.5, y: 3.5))
            ctx.move(to: CGPoint(x: 9, y: 11))
            ctx.addLine(to: CGPoint(x: 15, y: 11))
            ctx.move(to: CGPoint(x: 9, y: 15))
            ctx.addLine(to: CGPoint(x: 13.5, y: 15))
            ctx.strokePath()
        }
    }

    static func search() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.strokeEllipse(in: CGRect(x: 3.5, y: 3.5, width: 11.5, height: 11.5))
            ctx.move(to: CGPoint(x: 13.5, y: 13.5))
            ctx.addLine(to: CGPoint(x: 18.5, y: 18.5))
            ctx.strokePath()
        }
    }

    static func settings() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.6)
            ctx.strokeEllipse(in: CGRect(x: 8.2, y: 8.2, width: 5.6, height: 5.6))
            ctx.strokeEllipse(in: CGRect(x: 5, y: 5, width: 12, height: 12))
            for i in 0..<8 {
                let angle = CGFloat(i) * (.pi / 4)
                let x1 = 11 + cos(angle) * 6.2
                let y1 = 11 + sin(angle) * 6.2
                let x2 = 11 + cos(angle) * 9.0
                let y2 = 11 + sin(angle) * 9.0
                ctx.move(to: CGPoint(x: x1, y: y1))
                ctx.addLine(to: CGPoint(x: x2, y: y2))
            }
            ctx.strokePath()
        }
    }

    static func lyrics() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 20, height: 20)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 3.5, y: 5.5))
            ctx.addLine(to: CGPoint(x: 16.5, y: 5.5))
            ctx.move(to: CGPoint(x: 3.5, y: 10))
            ctx.addLine(to: CGPoint(x: 13.5, y: 10))
            ctx.move(to: CGPoint(x: 3.5, y: 14.5))
            ctx.addLine(to: CGPoint(x: 10.5, y: 14.5))
            ctx.strokePath()
        }
    }

    static func queue() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 20, height: 20)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 3.5, y: 5.5))
            ctx.addLine(to: CGPoint(x: 16.5, y: 5.5))
            ctx.move(to: CGPoint(x: 3.5, y: 10))
            ctx.addLine(to: CGPoint(x: 16.5, y: 10))
            ctx.move(to: CGPoint(x: 3.5, y: 14.5))
            ctx.addLine(to: CGPoint(x: 11.5, y: 14.5))
            ctx.strokePath()
        }
    }

    static func chevronDown() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 24, height: 24)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(2.2)
            ctx.move(to: CGPoint(x: 5.5, y: 9))
            ctx.addLine(to: CGPoint(x: 12, y: 15.5))
            ctx.addLine(to: CGPoint(x: 18.5, y: 9))
            ctx.strokePath()
        }
    }

    static func more() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            for x in [5.0, 11.0, 17.0] {
                ctx.fillEllipse(in: CGRect(x: x - 1.6, y: 9.4, width: 3.2, height: 3.2))
            }
        }
    }

    static func plus() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(2.0)
            ctx.move(to: CGPoint(x: 11, y: 4.5))
            ctx.addLine(to: CGPoint(x: 11, y: 17.5))
            ctx.move(to: CGPoint(x: 4.5, y: 11))
            ctx.addLine(to: CGPoint(x: 17.5, y: 11))
            ctx.strokePath()
        }
    }

    static func moon() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 19, height: 19)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            let p = UIBezierPath()
            p.move(to: CGPoint(x: 13.5, y: 12.2))
            p.addArc(withCenter: CGPoint(x: 9.5, y: 9.5), radius: 5.8, startAngle: 0.55, endAngle: 4.65, clockwise: true)
            p.addQuadCurve(to: CGPoint(x: 13.5, y: 12.2), controlPoint: CGPoint(x: 8.6, y: 9.8))
            p.stroke()
        }
    }

    static func playlistCover() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 24, height: 24)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 10, y: 16.5))
            ctx.addLine(to: CGPoint(x: 10, y: 6.5))
            ctx.addLine(to: CGPoint(x: 19, y: 4.5))
            ctx.addLine(to: CGPoint(x: 19, y: 14.5))
            ctx.strokePath()
            ctx.fillEllipse(in: CGRect(x: 5.5, y: 14, width: 5, height: 4.2))
            ctx.fillEllipse(in: CGRect(x: 14.5, y: 12, width: 5, height: 4.2))
        }
    }

    static func albumDisc() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            ctx.strokeEllipse(in: CGRect(x: 3, y: 3, width: 16, height: 16))
            ctx.strokeEllipse(in: CGRect(x: 8.8, y: 8.8, width: 4.4, height: 4.4))
        }
    }

    static func artist() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            ctx.strokeEllipse(in: CGRect(x: 7.2, y: 3.2, width: 7.6, height: 7.6))
            let p = UIBezierPath(arcCenter: CGPoint(x: 11, y: 19.5), radius: 7.2, startAngle: .pi * 1.12, endAngle: .pi * 1.88, clockwise: true)
            p.lineWidth = 1.7
            p.stroke()
        }
    }

    static func songNote() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 12, y: 4.5))
            ctx.addLine(to: CGPoint(x: 12, y: 15.5))
            ctx.move(to: CGPoint(x: 12, y: 4.5))
            ctx.addLine(to: CGPoint(x: 17.5, y: 6.5))
            ctx.strokePath()
            ctx.fillEllipse(in: CGRect(x: 6.8, y: 13.5, width: 6, height: 4.8))
        }
    }

    static func offline() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 11, y: 4))
            ctx.addLine(to: CGPoint(x: 11, y: 13.5))
            ctx.move(to: CGPoint(x: 7, y: 10))
            ctx.addLine(to: CGPoint(x: 11, y: 14))
            ctx.addLine(to: CGPoint(x: 15, y: 10))
            ctx.move(to: CGPoint(x: 4.5, y: 17.5))
            ctx.addLine(to: CGPoint(x: 17.5, y: 17.5))
            ctx.strokePath()
        }
    }

    static func heartOutline() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            let p = UIBezierPath()
            p.move(to: CGPoint(x: 11, y: 18))
            p.addCurve(to: CGPoint(x: 3.5, y: 8.8), controlPoint1: CGPoint(x: 6, y: 14.5), controlPoint2: CGPoint(x: 3.5, y: 11.8))
            p.addArc(withCenter: CGPoint(x: 7.2, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
            p.addArc(withCenter: CGPoint(x: 14.8, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
            p.addCurve(to: CGPoint(x: 11, y: 18), controlPoint1: CGPoint(x: 18.5, y: 11.8), controlPoint2: CGPoint(x: 16, y: 14.5))
            p.stroke()
        }
    }

    static func heartFill() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            let p = UIBezierPath()
            p.move(to: CGPoint(x: 11, y: 18))
            p.addCurve(to: CGPoint(x: 3.5, y: 8.8), controlPoint1: CGPoint(x: 6, y: 14.5), controlPoint2: CGPoint(x: 3.5, y: 11.8))
            p.addArc(withCenter: CGPoint(x: 7.2, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
            p.addArc(withCenter: CGPoint(x: 14.8, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
            p.addCurve(to: CGPoint(x: 11, y: 18), controlPoint1: CGPoint(x: 18.5, y: 11.8), controlPoint2: CGPoint(x: 16, y: 14.5))
            p.fill()
        }
    }

    static func lyricsBubble() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 24, height: 24)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            let p = UIBezierPath(roundedRect: CGRect(x: 3.5, y: 4, width: 17, height: 13), cornerRadius: 3.5)
            p.stroke()
            ctx.move(to: CGPoint(x: 8, y: 17))
            ctx.addLine(to: CGPoint(x: 6.5, y: 20.5))
            ctx.addLine(to: CGPoint(x: 11.5, y: 17))
            ctx.move(to: CGPoint(x: 7.5, y: 9))
            ctx.addLine(to: CGPoint(x: 16.5, y: 9))
            ctx.move(to: CGPoint(x: 7.5, y: 12.5))
            ctx.addLine(to: CGPoint(x: 13.5, y: 12.5))
            ctx.strokePath()
        }
    }

    static func queueInfinity() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 24, height: 24)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: 3.5, y: 6.5))
            ctx.addLine(to: CGPoint(x: 19.5, y: 6.5))
            ctx.move(to: CGPoint(x: 3.5, y: 11.5))
            ctx.addLine(to: CGPoint(x: 19.5, y: 11.5))
            ctx.move(to: CGPoint(x: 3.5, y: 16.5))
            ctx.addLine(to: CGPoint(x: 10.5, y: 16.5))
            ctx.strokePath()
            ctx.setLineWidth(1.5)
            ctx.strokeEllipse(in: CGRect(x: 13, y: 14.5, width: 3.8, height: 3.8))
            ctx.strokeEllipse(in: CGRect(x: 16.4, y: 14.5, width: 3.8, height: 3.8))
        }
    }

    static func infinity() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.8)
            ctx.strokeEllipse(in: CGRect(x: 3.2, y: 7.8, width: 7.8, height: 6.4))
            ctx.strokeEllipse(in: CGRect(x: 11.0, y: 7.8, width: 7.8, height: 6.4))
        }
    }

    static func crossfade() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            ctx.strokeEllipse(in: CGRect(x: 4, y: 6.5, width: 9, height: 9))
            ctx.strokeEllipse(in: CGRect(x: 9, y: 6.5, width: 9, height: 9))
        }
    }
}

enum MoodIcons {
    /// Minimalist line-art mood icons aligned with the playlist/tab icon style.
    static func icon(for mood: MoodPreset) -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.7)
            switch mood {
            case .auto:
                // Minimal sparkle star
                ctx.move(to: CGPoint(x: 11, y: 3.5))
                ctx.addQuadCurve(to: CGPoint(x: 18.5, y: 11), control: CGPoint(x: 11.8, y: 10.2))
                ctx.addQuadCurve(to: CGPoint(x: 11, y: 18.5), control: CGPoint(x: 11.8, y: 11.8))
                ctx.addQuadCurve(to: CGPoint(x: 3.5, y: 11), control: CGPoint(x: 10.2, y: 11.8))
                ctx.addQuadCurve(to: CGPoint(x: 11, y: 3.5), control: CGPoint(x: 10.2, y: 10.2))
                ctx.strokePath()
            case .chill:
                // Minimal calm wave lines
                for y in [7.5, 11.5, 15.5] {
                    ctx.move(to: CGPoint(x: 3.5, y: y))
                    ctx.addCurve(to: CGPoint(x: 18.5, y: y), control1: CGPoint(x: 8, y: y - 3), control2: CGPoint(x: 14, y: y + 3))
                }
                ctx.strokePath()
            case .hype:
                // Minimal lightning bolt
                ctx.move(to: CGPoint(x: 12.5, y: 3))
                ctx.addLine(to: CGPoint(x: 6, y: 12))
                ctx.addLine(to: CGPoint(x: 11, y: 12))
                ctx.addLine(to: CGPoint(x: 9.5, y: 19))
                ctx.addLine(to: CGPoint(x: 16, y: 10))
                ctx.addLine(to: CGPoint(x: 11, y: 10))
                ctx.closePath()
                ctx.strokePath()
            case .love:
                // Minimal heart outline
                let p = UIBezierPath()
                p.move(to: CGPoint(x: 11, y: 18))
                p.addCurve(to: CGPoint(x: 3.5, y: 8.8), controlPoint1: CGPoint(x: 6, y: 14.5), controlPoint2: CGPoint(x: 3.5, y: 11.8))
                p.addArc(withCenter: CGPoint(x: 7.2, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
                p.addArc(withCenter: CGPoint(x: 14.8, y: 8.0), radius: 3.7, startAngle: .pi, endAngle: 0, clockwise: true)
                p.addCurve(to: CGPoint(x: 11, y: 18), controlPoint1: CGPoint(x: 18.5, y: 11.8), controlPoint2: CGPoint(x: 16, y: 14.5))
                p.stroke()
            case .night:
                // Minimal crescent moon
                let p = UIBezierPath()
                p.move(to: CGPoint(x: 15.8, y: 14.2))
                p.addArc(withCenter: CGPoint(x: 11, y: 11), radius: 6.8, startAngle: 0.55, endAngle: 4.65, clockwise: true)
                p.addQuadCurve(to: CGPoint(x: 15.8, y: 14.2), controlPoint: CGPoint(x: 10.2, y: 11.4))
                p.stroke()
            case .vi:
                // Minimal acoustic sound bars
                let hs: [(CGFloat, CGFloat)] = [(5.5, 5), (9, 10), (12.5, 7), (16, 12)]
                for (x, h) in hs {
                    ctx.move(to: CGPoint(x: x, y: 11 - h * 0.5))
                    ctx.addLine(to: CGPoint(x: x, y: 11 + h * 0.5))
                }
                ctx.strokePath()
            case .intl:
                // Minimal globe outline
                ctx.strokeEllipse(in: CGRect(x: 3.5, y: 3.5, width: 15, height: 15))
                ctx.strokeEllipse(in: CGRect(x: 7.5, y: 3.5, width: 7, height: 15))
                ctx.move(to: CGPoint(x: 3.5, y: 11))
                ctx.addLine(to: CGPoint(x: 18.5, y: 11))
                ctx.strokePath()
            }
        }
    }
}

enum PlayerIcons {
    static func play() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 26, height: 26)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.move(to: CGPoint(x: 7, y: 4.5))
            ctx.addLine(to: CGPoint(x: 21.5, y: 13))
            ctx.addLine(to: CGPoint(x: 7, y: 21.5))
            ctx.closePath()
            ctx.fillPath()
        }
    }

    static func pause() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 26, height: 26)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            UIBezierPath(roundedRect: CGRect(x: 6.5, y: 5, width: 4.8, height: 16), cornerRadius: 1.5).fill()
            UIBezierPath(roundedRect: CGRect(x: 14.7, y: 5, width: 4.8, height: 16), cornerRadius: 1.5).fill()
        }
    }

    static func playLarge() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 40, height: 40)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.move(to: CGPoint(x: 10, y: 6))
            ctx.addLine(to: CGPoint(x: 33, y: 20))
            ctx.addLine(to: CGPoint(x: 10, y: 34))
            ctx.closePath()
            ctx.fillPath()
        }
    }

    static func pauseLarge() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 40, height: 40)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            UIBezierPath(roundedRect: CGRect(x: 9, y: 7, width: 8, height: 26), cornerRadius: 2.2).fill()
            UIBezierPath(roundedRect: CGRect(x: 23, y: 7, width: 8, height: 26), cornerRadius: 2.2).fill()
        }
    }

    static func prev() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 28, height: 28)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            UIBezierPath(roundedRect: CGRect(x: 5, y: 6.5, width: 2.8, height: 15), cornerRadius: 1.2).fill()
            ctx.move(to: CGPoint(x: 22, y: 6.5))
            ctx.addLine(to: CGPoint(x: 9.5, y: 14))
            ctx.addLine(to: CGPoint(x: 22, y: 21.5))
            ctx.closePath()
            ctx.fillPath()
        }
    }

    static func next() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 28, height: 28)) { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            UIBezierPath(roundedRect: CGRect(x: 20.2, y: 6.5, width: 2.8, height: 15), cornerRadius: 1.2).fill()
            ctx.move(to: CGPoint(x: 6, y: 6.5))
            ctx.addLine(to: CGPoint(x: 18.5, y: 14))
            ctx.addLine(to: CGPoint(x: 6, y: 21.5))
            ctx.closePath()
            ctx.fillPath()
        }
    }

    static func shuffle() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.move(to: CGPoint(x: 3, y: 7))
            ctx.addLine(to: CGPoint(x: 7, y: 7))
            ctx.addLine(to: CGPoint(x: 14, y: 15))
            ctx.addLine(to: CGPoint(x: 19, y: 15))
            ctx.move(to: CGPoint(x: 3, y: 15))
            ctx.addLine(to: CGPoint(x: 7, y: 15))
            ctx.addLine(to: CGPoint(x: 14, y: 7))
            ctx.addLine(to: CGPoint(x: 19, y: 7))
            ctx.move(to: CGPoint(x: 16.5, y: 4.5))
            ctx.addLine(to: CGPoint(x: 19, y: 7))
            ctx.addLine(to: CGPoint(x: 16.5, y: 9.5))
            ctx.move(to: CGPoint(x: 16.5, y: 12.5))
            ctx.addLine(to: CGPoint(x: 19, y: 15))
            ctx.addLine(to: CGPoint(x: 16.5, y: 17.5))
            ctx.strokePath()
        }
    }

    static func repeatIcon() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.move(to: CGPoint(x: 4, y: 11))
            ctx.addLine(to: CGPoint(x: 4, y: 8))
            ctx.addLine(to: CGPoint(x: 18, y: 8))
            ctx.move(to: CGPoint(x: 15.5, y: 5.5))
            ctx.addLine(to: CGPoint(x: 18, y: 8))
            ctx.addLine(to: CGPoint(x: 15.5, y: 10.5))
            ctx.move(to: CGPoint(x: 18, y: 11))
            ctx.addLine(to: CGPoint(x: 18, y: 14))
            ctx.addLine(to: CGPoint(x: 4, y: 14))
            ctx.move(to: CGPoint(x: 6.5, y: 11.5))
            ctx.addLine(to: CGPoint(x: 4, y: 14))
            ctx.addLine(to: CGPoint(x: 6.5, y: 16.5))
            ctx.strokePath()
        }
    }
}

extension UIView {
    /// Subtle GPU-only spring bounce for tactile toggles (Heart, Play/Pause, Pills, Instrumental).
    func zmPopBounce(scale: CGFloat = 1.18) {
        layer.removeAnimation(forKey: "zm_pop")
        transform = .identity
        UIView.animate(withDuration: 0.10, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.transform = CGAffineTransform(scaleX: scale, y: scale)
        }, completion: { _ in
            UIView.animate(withDuration: 0.34, delay: 0, usingSpringWithDamping: 0.56, initialSpringVelocity: 0.7, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
                self.transform = .identity
            }, completion: nil)
        })
    }
}

extension UIButton {
    func enableSpringTap() {
        addTarget(self, action: #selector(zmPressDown), for: [.touchDown, .touchDragEnter])
        addTarget(self, action: #selector(zmPressUp), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
    }

    @objc private func zmPressDown() {
        UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.transform = CGAffineTransform(scaleX: 0.94, y: 0.94)
        }, completion: nil)
    }

    @objc private func zmPressUp() {
        UIView.animate(withDuration: 0.34, delay: 0, usingSpringWithDamping: 0.62, initialSpringVelocity: 0.6, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
            self.transform = .identity
        }, completion: nil)
    }
}
