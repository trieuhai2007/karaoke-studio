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
    static func homeFilled() -> UIImage {
        return zmDrawIcon { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            ctx.move(to: CGPoint(x: 4, y: 11))
            ctx.addLine(to: CGPoint(x: 12, y: 4))
            ctx.addLine(to: CGPoint(x: 20, y: 11))
            ctx.strokePath()
            UIBezierPath(rect: CGRect(x: 6.5, y: 10.5, width: 11, height: 9.5)).fill()
            ctx.setBlendMode(.clear)
            UIBezierPath(roundedRect: CGRect(x: 10.2, y: 14, width: 3.6, height: 6), cornerRadius: 1).fill()
        }
    }

    static func libraryFilled() -> UIImage {
        return zmDrawIcon { ctx in
            ctx.setFillColor(UIColor.black.cgColor)
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(1.9)
            UIBezierPath(roundedRect: CGRect(x: 5, y: 6.5, width: 14, height: 13), cornerRadius: 3).fill()
            ctx.move(to: CGPoint(x: 7.5, y: 3.5))
            ctx.addLine(to: CGPoint(x: 16.5, y: 3.5))
            ctx.strokePath()
            ctx.setBlendMode(.clear)
            ctx.move(to: CGPoint(x: 9, y: 11))
            ctx.addLine(to: CGPoint(x: 15, y: 11))
            ctx.move(to: CGPoint(x: 9, y: 15))
            ctx.addLine(to: CGPoint(x: 13.5, y: 15))
            ctx.strokePath()
        }
    }

    static func searchFilled() -> UIImage {
        return zmDrawIcon(size: CGSize(width: 22, height: 22)) { ctx in
            ctx.setFillColor(UIColor(white: 0.0, alpha: 0.28).cgColor)
            ctx.fillEllipse(in: CGRect(x: 3.7, y: 3.7, width: 11, height: 11))
            ctx.setStrokeColor(UIColor.black.cgColor)
            ctx.setLineWidth(2.7)
            ctx.strokeEllipse(in: CGRect(x: 3.7, y: 3.7, width: 11, height: 11))
            ctx.move(to: CGPoint(x: 13.5, y: 13.5))
            ctx.addLine(to: CGPoint(x: 18.5, y: 18.5))
            ctx.strokePath()
        }
    }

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
            ctx.move(to: CGPoint(x: 8.2, y: 4.5))
            ctx.addLine(to: CGPoint(x: 22.7, y: 13))
            ctx.addLine(to: CGPoint(x: 8.2, y: 21.5))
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
            ctx.move(to: CGPoint(x: 12.2, y: 6))
            ctx.addLine(to: CGPoint(x: 35.2, y: 20))
            ctx.addLine(to: CGPoint(x: 12.2, y: 34))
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

extension UIColor {
    convenience init?(zmHex: String) {
        var s = zmHex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let val = UInt32(s, radix: 16) else { return nil }
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: 1.0)
    }
}

enum EditorialCovers {
    private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 16
        return c
    }()

    /// Renders crisp Apple Music Essentials-style custom artwork (Santa Hat, Lucky Red Envelope,
    /// Heart, Sun & Wave, Crescent Moon, or Music Note) honoring server-driven kicker & colors.
    /// Cached once in NSCache at 264x264 so scrolling stays locked at 60fps on iPhone 6 (A8, 1 GB RAM).
    static func cover(for playlist: FeaturedPlaylist) -> UIImage {
        return renderCover(
            key: playlist.cover_key,
            title: playlist.title,
            kicker: playlist.kicker,
            accentHex: playlist.accent_hex,
            accentHex2: playlist.accent_hex_2
        )
    }

    static func cover(forKey key: String, title: String) -> UIImage {
        return renderCover(key: key, title: title, kicker: nil, accentHex: nil, accentHex2: nil)
    }

    static func thumbnail(for playlist: FeaturedPlaylist, side: CGFloat = 38, cornerRadius: CGFloat = 6) -> UIImage {
        let cacheKey = "thumb|\(playlist.id)|\(playlist.cover_key)|\(playlist.title)|\(playlist.kicker ?? "")|\(playlist.accent_hex ?? "")|\(playlist.accent_hex_2 ?? "")|\(Int(side))" as NSString
        if let hit = cache.object(forKey: cacheKey) { return hit }
        let full = cover(for: playlist)
        let out = makeRoundedThumb(from: full, side: side, cornerRadius: cornerRadius)
        cache.setObject(out, forKey: cacheKey)
        return out
    }

    static func thumbnail(forKey key: String, title: String, side: CGFloat = 38, cornerRadius: CGFloat = 6) -> UIImage {
        let cacheKey = "\(key)|\(title)|thumb|\(Int(side))" as NSString
        if let hit = cache.object(forKey: cacheKey) { return hit }
        let full = cover(forKey: key, title: title)
        let out = makeRoundedThumb(from: full, side: side, cornerRadius: cornerRadius)
        cache.setObject(out, forKey: cacheKey)
        return out
    }

    private static func makeRoundedThumb(from full: UIImage, side: CGFloat, cornerRadius: CGFloat) -> UIImage {
        let sz = CGSize(width: side, height: side)
        UIGraphicsBeginImageContextWithOptions(sz, false, 0)
        UIBezierPath(roundedRect: CGRect(origin: .zero, size: sz), cornerRadius: cornerRadius).addClip()
        full.draw(in: CGRect(origin: .zero, size: sz))
        let out = UIGraphicsGetImageFromCurrentImageContext() ?? full
        UIGraphicsEndImageContext()
        return out
    }

    private static func renderCover(key: String, title: String, kicker: String?, accentHex: String?, accentHex2: String?) -> UIImage {
        let k = key.lowercased()
        let cacheKey = "\(k)|\(title)|\(kicker ?? "")|\(accentHex ?? "")|\(accentHex2 ?? "")|264" as NSString
        if let hit = cache.object(forKey: cacheKey) { return hit }

        let size = CGSize(width: 264, height: 264)
        UIGraphicsBeginImageContextWithOptions(size, true, 0)
        guard let ctx = UIGraphicsGetCurrentContext() else {
            UIGraphicsEndImageContext()
            return UIImage()
        }
        let rect = CGRect(origin: .zero, size: size)
        let cs = CGColorSpaceCreateDeviceRGB()
        let c1 = accentHex.flatMap { UIColor(zmHex: $0) }
        let c2 = accentHex2.flatMap { UIColor(zmHex: $0) }
        let customKicker = (kicker ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        switch k {
        case "christmas":
            drawChristmasCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC · NOEL" : customKicker, c1: c1, c2: c2)
        case "tet":
            drawTetCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC · XUÂN" : customKicker, c1: c1, c2: c2)
        case "love":
            drawLoveCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC · TÌNH YÊU" : customKicker, c1: c1, c2: c2)
        case "summer":
            drawSummerCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC · MÙA HÈ" : customKicker, c1: c1, c2: c2)
        case "night", "chill":
            drawNightCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC · CHILL" : customKicker, c1: c1, c2: c2)
        default:
            drawDefaultCover(ctx: ctx, rect: rect, cs: cs, title: title, kicker: customKicker.isEmpty ? "ZUNNI MUSIC" : customKicker, c1: c1, c2: c2)
        }

        let img = UIGraphicsGetImageFromCurrentImageContext() ?? UIImage()
        UIGraphicsEndImageContext()
        cache.setObject(img, forKey: cacheKey)
        return img
    }

    private static func drawEditorialKicker(_ text: String, color: UIColor, in rect: CGRect) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 10, weight: .bold),
            .foregroundColor: color,
            .kern: 1.1
        ]
        (text as NSString).draw(at: CGPoint(x: 18, y: 16), withAttributes: attrs)
    }

    private static func drawEditorialTitle(_ text: String, color: UIColor, in rect: CGRect) {
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byTruncatingTail
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 23, weight: .heavy),
            .foregroundColor: color,
            .paragraphStyle: para
        ]
        let box = CGRect(x: 18, y: rect.height - 46, width: rect.width - 36, height: 32)
        (text as NSString).draw(in: box, withAttributes: attrs)
    }

    // MARK: - Christmas Cover (Festive Santa Hat — Mũ Giáng sinh)

    private static func drawChristmasCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.72, green: 0.08, blue: 0.16, alpha: 1.0)
        let mid = UIColor(red: 0.48, green: 0.06, blue: 0.14, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.09, green: 0.25, blue: 0.18, alpha: 1.0)
        let colors = [top.cgColor, mid.cgColor, bot.cgColor] as CFArray
        if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 0.55, 1.0]) {
            ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: 0), end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }

        let flakes: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (36, 54, 5, 0.22), (72, 34, 3, 0.28), (218, 42, 6, 0.20),
            (236, 86, 3.5, 0.26), (44, 178, 4.5, 0.18), (222, 186, 5, 0.22),
            (188, 60, 2.8, 0.30), (96, 200, 3, 0.16), (206, 144, 3.2, 0.20)
        ]
        for (x, y, r, a) in flakes {
            ctx.setFillColor(UIColor(white: 1.0, alpha: a).cgColor)
            ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
        }

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 8), blur: 16, color: UIColor(white: 0.0, alpha: 0.34).cgColor)
        let cone = UIBezierPath()
        cone.move(to: CGPoint(x: 68, y: 158))
        cone.addCurve(to: CGPoint(x: 132, y: 70), controlPoint1: CGPoint(x: 74, y: 102), controlPoint2: CGPoint(x: 102, y: 70))
        cone.addCurve(to: CGPoint(x: 204, y: 118), controlPoint1: CGPoint(x: 164, y: 70), controlPoint2: CGPoint(x: 196, y: 88))
        cone.addCurve(to: CGPoint(x: 184, y: 126), controlPoint1: CGPoint(x: 206, y: 126), controlPoint2: CGPoint(x: 194, y: 130))
        cone.addCurve(to: CGPoint(x: 170, y: 158), controlPoint1: CGPoint(x: 170, y: 120), controlPoint2: CGPoint(x: 172, y: 140))
        cone.close()
        UIColor(red: 0.94, green: 0.15, blue: 0.22, alpha: 1.0).setFill()
        cone.fill()
        ctx.restoreGState()

        let sheen = UIBezierPath()
        sheen.move(to: CGPoint(x: 84, y: 144))
        sheen.addCurve(to: CGPoint(x: 138, y: 84), controlPoint1: CGPoint(x: 90, y: 106), controlPoint2: CGPoint(x: 112, y: 84))
        sheen.lineWidth = 5
        sheen.lineCapStyle = .round
        UIColor(white: 1.0, alpha: 0.20).setStroke()
        sheen.stroke()

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 4), blur: 8, color: UIColor(white: 0.0, alpha: 0.22).cgColor)
        let brim = UIBezierPath(roundedRect: CGRect(x: 56, y: 148, width: 128, height: 32), cornerRadius: 16)
        UIColor(red: 0.98, green: 0.98, blue: 0.99, alpha: 1.0).setFill()
        brim.fill()
        let pom = UIBezierPath(ovalIn: CGRect(x: 186, y: 108, width: 34, height: 34))
        UIColor(red: 0.98, green: 0.98, blue: 0.99, alpha: 1.0).setFill()
        pom.fill()
        ctx.restoreGState()

        let brimShade = UIBezierPath()
        brimShade.move(to: CGPoint(x: 68, y: 174))
        brimShade.addLine(to: CGPoint(x: 172, y: 174))
        brimShade.lineWidth = 3
        brimShade.lineCapStyle = .round
        UIColor(red: 0.84, green: 0.86, blue: 0.90, alpha: 0.55).setStroke()
        brimShade.stroke()

        drawEditorialKicker(kicker, color: UIColor(white: 1.0, alpha: 0.78), in: rect)
        drawEditorialTitle(title.isEmpty ? "Giáng sinh" : title, color: .white, in: rect)
    }

    // MARK: - Tet Cover (Lucky Red Envelope — Phong bao lì xì)

    private static func drawTetCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.86, green: 0.11, blue: 0.16, alpha: 1.0)
        let mid = UIColor(red: 0.68, green: 0.06, blue: 0.12, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.44, green: 0.04, blue: 0.09, alpha: 1.0)
        let colors = [top.cgColor, mid.cgColor, bot.cgColor] as CFArray
        if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 0.58, 1.0]) {
            ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: 0), end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }

        let golds: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (38, 62, 5.5, 0.28), (64, 42, 3, 0.34), (218, 48, 6.5, 0.26),
            (232, 92, 3.5, 0.32), (46, 174, 4.5, 0.24), (218, 178, 5, 0.28),
            (196, 68, 3, 0.34), (82, 194, 3, 0.20)
        ]
        for (x, y, r, a) in golds {
            ctx.setFillColor(UIColor(red: 1.0, green: 0.84, blue: 0.36, alpha: a).cgColor)
            ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
        }

        ctx.saveGState()
        ctx.translateBy(x: 132, y: 124)
        ctx.rotate(by: -0.09)

        let envRect = CGRect(x: -54, y: -68, width: 108, height: 136)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 10), blur: 18, color: UIColor(white: 0.0, alpha: 0.36).cgColor)
        let envBody = UIBezierPath(roundedRect: envRect, cornerRadius: 12)
        UIColor(red: 0.92, green: 0.14, blue: 0.18, alpha: 1.0).setFill()
        envBody.fill()
        ctx.restoreGState()

        let trimPath = UIBezierPath(roundedRect: envRect.insetBy(dx: 5, dy: 5), cornerRadius: 8)
        UIColor(red: 0.99, green: 0.82, blue: 0.36, alpha: 0.72).setStroke()
        trimPath.lineWidth = 1.6
        trimPath.stroke()

        let flap = UIBezierPath()
        flap.move(to: CGPoint(x: envRect.minX, y: envRect.minY + 10))
        flap.addQuadCurve(to: CGPoint(x: envRect.minX + 12, y: envRect.minY), controlPoint: CGPoint(x: envRect.minX, y: envRect.minY))
        flap.addLine(to: CGPoint(x: envRect.maxX - 12, y: envRect.minY))
        flap.addQuadCurve(to: CGPoint(x: envRect.maxX, y: envRect.minY + 10), controlPoint: CGPoint(x: envRect.maxX, y: envRect.minY))
        flap.addLine(to: CGPoint(x: envRect.maxX, y: envRect.minY + 26))
        flap.addQuadCurve(to: CGPoint(x: envRect.minX, y: envRect.minY + 26), controlPoint: CGPoint(x: 0, y: envRect.minY + 62))
        flap.close()
        UIColor(red: 0.82, green: 0.09, blue: 0.14, alpha: 1.0).setFill()
        flap.fill()

        let flapRim = UIBezierPath()
        flapRim.move(to: CGPoint(x: envRect.minX + 4, y: envRect.minY + 26))
        flapRim.addQuadCurve(to: CGPoint(x: envRect.maxX - 4, y: envRect.minY + 26), controlPoint: CGPoint(x: 0, y: envRect.minY + 60))
        UIColor(red: 1.0, green: 0.85, blue: 0.42, alpha: 0.92).setStroke()
        flapRim.lineWidth = 2.2
        flapRim.stroke()

        let coinRect = CGRect(x: -20, y: envRect.minY + 34, width: 40, height: 40)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 3), blur: 6, color: UIColor(white: 0.0, alpha: 0.25).cgColor)
        UIColor(red: 1.0, green: 0.84, blue: 0.34, alpha: 1.0).setFill()
        UIBezierPath(ovalIn: coinRect).fill()
        ctx.restoreGState()

        let innerCoin = UIBezierPath(ovalIn: coinRect.insetBy(dx: 4, dy: 4))
        UIColor(red: 0.84, green: 0.56, blue: 0.10, alpha: 0.65).setStroke()
        innerCoin.lineWidth = 1.4
        innerCoin.stroke()

        let hole = UIBezierPath(roundedRect: CGRect(x: -5.5, y: envRect.minY + 48.5, width: 11, height: 11), cornerRadius: 1.5)
        UIColor(red: 0.86, green: 0.11, blue: 0.16, alpha: 1.0).setFill()
        hole.fill()

        ctx.restoreGState()

        drawEditorialKicker(kicker, color: UIColor(red: 1.0, green: 0.88, blue: 0.55, alpha: 0.88), in: rect)
        drawEditorialTitle(title.isEmpty ? "Tết" : title, color: UIColor(red: 1.0, green: 0.94, blue: 0.78, alpha: 1.0), in: rect)
    }

    // MARK: - Reusable Emblems for Future Server-Driven Playlists

    private static func drawLoveCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.95, green: 0.26, blue: 0.45, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.48, green: 0.12, blue: 0.34, alpha: 1.0)
        if let grad = CGGradient(colorsSpace: cs, colors: [top.cgColor, bot.cgColor] as CFArray, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(grad, start: .zero, end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 8), blur: 16, color: UIColor(white: 0.0, alpha: 0.28).cgColor)
        let p = UIBezierPath()
        p.move(to: CGPoint(x: 132, y: 178))
        p.addCurve(to: CGPoint(x: 70, y: 108), controlPoint1: CGPoint(x: 84, y: 148), controlPoint2: CGPoint(x: 70, y: 128))
        p.addArc(withCenter: CGPoint(x: 101, y: 104), radius: 31, startAngle: .pi, endAngle: 0, clockwise: true)
        p.addArc(withCenter: CGPoint(x: 163, y: 104), radius: 31, startAngle: .pi, endAngle: 0, clockwise: true)
        p.addCurve(to: CGPoint(x: 132, y: 178), controlPoint1: CGPoint(x: 194, y: 128), controlPoint2: CGPoint(x: 180, y: 148))
        p.close()
        UIColor(white: 1.0, alpha: 0.94).setFill()
        p.fill()
        ctx.restoreGState()
        drawEditorialKicker(kicker, color: UIColor(white: 1.0, alpha: 0.82), in: rect)
        drawEditorialTitle(title, color: .white, in: rect)
    }

    private static func drawSummerCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.99, green: 0.56, blue: 0.20, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.14, green: 0.54, blue: 0.72, alpha: 1.0)
        if let grad = CGGradient(colorsSpace: cs, colors: [top.cgColor, bot.cgColor] as CFArray, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(grad, start: .zero, end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 6), blur: 16, color: UIColor(red: 1.0, green: 0.85, blue: 0.32, alpha: 0.45).cgColor)
        UIColor(red: 1.0, green: 0.90, blue: 0.46, alpha: 0.96).setFill()
        UIBezierPath(ovalIn: CGRect(x: 92, y: 74, width: 80, height: 80)).fill()
        ctx.restoreGState()
        for idx in 0..<2 {
            let y = CGFloat(158 + idx * 18)
            let w = UIBezierPath()
            w.move(to: CGPoint(x: 68, y: y))
            w.addCurve(to: CGPoint(x: 196, y: y), controlPoint1: CGPoint(x: 108, y: y - 16), controlPoint2: CGPoint(x: 156, y: y + 16))
            w.lineWidth = 7
            w.lineCapStyle = .round
            UIColor(white: 1.0, alpha: idx == 0 ? 0.90 : 0.60).setStroke()
            w.stroke()
        }
        drawEditorialKicker(kicker, color: UIColor(white: 1.0, alpha: 0.85), in: rect)
        drawEditorialTitle(title, color: .white, in: rect)
    }

    private static func drawNightCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.16, green: 0.18, blue: 0.36, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.06, green: 0.07, blue: 0.14, alpha: 1.0)
        if let grad = CGGradient(colorsSpace: cs, colors: [top.cgColor, bot.cgColor] as CFArray, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(grad, start: .zero, end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }
        let stars: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (48, 62, 2.5, 0.7), (206, 54, 3, 0.8), (186, 108, 2, 0.6), (62, 162, 2, 0.5), (222, 152, 2.5, 0.65)
        ]
        for (x, y, r, a) in stars {
            ctx.setFillColor(UIColor(white: 1.0, alpha: a).cgColor)
            ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
        }
        ctx.saveGState()
        ctx.setShadow(offset: .zero, blur: 14, color: UIColor(red: 1.0, green: 0.92, blue: 0.68, alpha: 0.35).cgColor)
        let moon = UIBezierPath()
        moon.addArc(withCenter: CGPoint(x: 132, y: 124), radius: 46, startAngle: 0.52, endAngle: 4.72, clockwise: true)
        moon.addQuadCurve(to: CGPoint(x: 172, y: 147), controlPoint: CGPoint(x: 126, y: 122))
        moon.close()
        UIColor(red: 1.0, green: 0.94, blue: 0.74, alpha: 0.96).setFill()
        moon.fill()
        ctx.restoreGState()
        drawEditorialKicker(kicker, color: UIColor(white: 1.0, alpha: 0.76), in: rect)
        drawEditorialTitle(title, color: .white, in: rect)
    }

    private static func drawDefaultCover(ctx: CGContext, rect: CGRect, cs: CGColorSpace, title: String, kicker: String, c1: UIColor?, c2: UIColor?) {
        let top = c1 ?? UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 1.0)
        let bot = c2 ?? UIColor(red: 0.42, green: 0.08, blue: 0.24, alpha: 1.0)
        if let grad = CGGradient(colorsSpace: cs, colors: [top.cgColor, bot.cgColor] as CFArray, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(grad, start: .zero, end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
        }
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: 6), blur: 14, color: UIColor(white: 0.0, alpha: 0.28).cgColor)
        let note = UIBezierPath()
        note.move(to: CGPoint(x: 120, y: 158))
        note.addLine(to: CGPoint(x: 120, y: 80))
        note.addLine(to: CGPoint(x: 174, y: 68))
        note.addLine(to: CGPoint(x: 174, y: 142))
        note.lineWidth = 8
        note.lineCapStyle = .round
        note.lineJoinStyle = .round
        UIColor(white: 1.0, alpha: 0.94).setStroke()
        note.stroke()
        UIColor(white: 1.0, alpha: 0.94).setFill()
        UIBezierPath(ovalIn: CGRect(x: 92, y: 142, width: 34, height: 26)).fill()
        UIBezierPath(ovalIn: CGRect(x: 146, y: 128, width: 34, height: 26)).fill()
        ctx.restoreGState()
        drawEditorialKicker(kicker, color: UIColor(white: 1.0, alpha: 0.80), in: rect)
        drawEditorialTitle(title, color: .white, in: rect)
    }
}

/// Shared design tokens (spacing / radius / typography / hairline) for a consistent 2026 look.
enum ZM {
    enum Space {
        static let xs: CGFloat = 4
        static let s: CGFloat = 8
        static let m: CGFloat = 12
        static let l: CGFloat = 16
        static let xl: CGFloat = 20
    }
    enum Radius {
        static let s: CGFloat = 6
        static let m: CGFloat = 10
        static let l: CGFloat = 14
        static let pill: CGFloat = 16
    }
    enum Font {
        static let largeTitle = UIFont.systemFont(ofSize: 34, weight: .bold)
        static let sectionTitle = UIFont.systemFont(ofSize: 21, weight: .bold)
        static let kicker = UIFont.systemFont(ofSize: 11, weight: .bold)
        static let body = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
        static let caption = UIFont.systemFont(ofSize: 12.5, weight: .regular)
    }
    static let hairline: CGFloat = 1.0 / UIScreen.main.scale
}

extension UIColor {
    func zmShaded(_ delta: CGFloat) -> UIColor {
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard getHue(&h, saturation: &s, brightness: &b, alpha: &a) else { return self }
        return UIColor(hue: h, saturation: s, brightness: max(0, min(1, b + delta)), alpha: a)
    }
}

/// Button whose background is a 3-tone gradient with a hairline border and a soft shadow (fixed shadowPath => cheap on A8).
/// Decorative subviews (tilted art) go into `clipView`, which clips to the rounded corners.
final class ZMGradientButton: UIButton {
    override class var layerClass: AnyClass { return CAGradientLayer.self }
    let clipView = UIView()
    private var cardRadius: CGFloat = ZM.Radius.m

    func applyStyle(base: UIColor, radius: CGFloat) {
        cardRadius = radius
        if let g = layer as? CAGradientLayer {
            g.colors = [base.zmShaded(0.12).cgColor, base.cgColor, base.zmShaded(-0.14).cgColor]
            g.locations = [0.0, 0.5, 1.0]
            g.startPoint = CGPoint(x: 0, y: 0)
            g.endPoint = CGPoint(x: 1, y: 1)
            g.cornerRadius = radius
            g.borderWidth = 0.5
            g.borderColor = UIColor(white: 1.0, alpha: 0.18).cgColor
            g.shadowColor = UIColor.black.cgColor
            g.shadowOpacity = 0.18
            g.shadowRadius = 7
            g.shadowOffset = CGSize(width: 0, height: 4)
        }
        if clipView.superview == nil {
            clipView.isUserInteractionEnabled = false
            clipView.clipsToBounds = true
            clipView.translatesAutoresizingMaskIntoConstraints = false
            addSubview(clipView)
            NSLayoutConstraint.activate([
                clipView.topAnchor.constraint(equalTo: topAnchor),
                clipView.bottomAnchor.constraint(equalTo: bottomAnchor),
                clipView.leadingAnchor.constraint(equalTo: leadingAnchor),
                clipView.trailingAnchor.constraint(equalTo: trailingAnchor)
            ])
        }
        clipView.layer.cornerRadius = radius
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: cardRadius).cgPath
    }
}

/// Tiny 3-bar animated equalizer (CABasicAnimation on transform.scale.y). Stops itself in background / off-screen.
final class EqualizerView: UIView {
    private var bars: [CALayer] = []
    private var wantsAnimating = false
    var barColor: UIColor = UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 1.0) {
        didSet { bars.forEach { $0.backgroundColor = barColor.cgColor } }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        setup()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setup()
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    private func setup() {
        isUserInteractionEnabled = false
        backgroundColor = .clear
        for _ in 0..<3 {
            let b = CALayer()
            b.backgroundColor = barColor.cgColor
            b.cornerRadius = 1
            b.anchorPoint = CGPoint(x: 0.5, y: 1.0)
            layer.addSublayer(b)
            bars.append(b)
        }
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(applyStateNote), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(applyStateNote), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func applyStateNote() { applyState() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let gap: CGFloat = 2
        let w = max(1, (bounds.width - gap * 2) / 3)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (i, b) in bars.enumerated() {
            b.bounds = CGRect(x: 0, y: 0, width: w, height: bounds.height)
            b.position = CGPoint(x: w / 2 + CGFloat(i) * (w + gap), y: bounds.height)
        }
        CATransaction.commit()
        applyState()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyState()
    }

    func setAnimating(_ on: Bool) {
        wantsAnimating = on
        applyState()
    }

    private func applyState() {
        let shouldRun = wantsAnimating && window != nil && UIApplication.shared.applicationState != .background
        let durations: [CFTimeInterval] = [0.46, 0.62, 0.52]
        let rest: [CGFloat] = [0.45, 0.85, 0.62]
        for (i, b) in bars.enumerated() {
            if shouldRun {
                if b.animation(forKey: "zm_eq") == nil {
                    let a = CABasicAnimation(keyPath: "transform.scale.y")
                    a.fromValue = 0.28
                    a.toValue = 1.0
                    a.duration = durations[i]
                    a.autoreverses = true
                    a.repeatCount = .infinity
                    a.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    a.timeOffset = Double(i) * 0.17
                    b.add(a, forKey: "zm_eq")
                }
            } else {
                b.removeAnimation(forKey: "zm_eq")
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                b.transform = CATransform3DMakeScale(1, rest[i], 1)
                CATransaction.commit()
            }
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
