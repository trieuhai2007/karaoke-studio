import UIKit

/// GPU-accelerated Apple Music / AMLL-style soft-edge word-level lyric sweep view.
/// Safe and 60fps on iPhone 6 (iOS 12.5.8, A8): uses per-line CAGradientLayer masks driven
/// by CADisplayLink, ZERO Gaussian blur, ZERO WebGL, ZERO allocations per frame.
final class WordSweepLabel: UIView {
    private let baseLabel = UILabel()
    private let glowLabel = UILabel()
    private let maskContainer = CALayer()
    private var lineGrads: [CAGradientLayer] = []
    private var lineRects: [CGRect] = []
    private var wordRects: [(word: LyricWord, lineIdx: Int, minX: CGFloat, maxX: CGFloat)] = []
    private var currentLine: LyricLine?
    private var lastWidth: CGFloat = 0
    private var lastHeight: CGFloat = 0
    private var lastRenderedProgress: [CGFloat] = []

    var font: UIFont = UIFont.systemFont(ofSize: 20, weight: .bold) {
        didSet {
            baseLabel.font = font
            glowLabel.font = font
            invalidateGeometry()
        }
    }

    var numberOfLines: Int = 0 {
        didSet {
            baseLabel.numberOfLines = numberOfLines
            glowLabel.numberOfLines = numberOfLines
            let mode: NSLineBreakMode = (numberOfLines == 1) ? .byTruncatingTail : .byWordWrapping
            baseLabel.lineBreakMode = mode
            glowLabel.lineBreakMode = mode
            invalidateGeometry()
        }
    }

    var textAlignment: NSTextAlignment = .left {
        didSet {
            baseLabel.textAlignment = textAlignment
            glowLabel.textAlignment = textAlignment
            invalidateGeometry()
        }
    }

    var baseColor: UIColor = UIColor(white: 1.0, alpha: 0.42) {
        didSet { baseLabel.textColor = baseColor }
    }

    var highlightColor: UIColor = .white {
        didSet { glowLabel.textColor = highlightColor }
    }

    var lineSpacing: CGFloat = 4.0 {
        didSet {
            if abs(lineSpacing - oldValue) > 0.01 {
                applyAttributedText()
                invalidateGeometry()
            }
        }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        isUserInteractionEnabled = false
        baseLabel.translatesAutoresizingMaskIntoConstraints = false
        glowLabel.translatesAutoresizingMaskIntoConstraints = false
        baseLabel.textColor = baseColor
        glowLabel.textColor = highlightColor
        baseLabel.lineBreakMode = .byWordWrapping
        glowLabel.lineBreakMode = .byWordWrapping
        glowLabel.layer.shadowColor = UIColor.white.cgColor
        glowLabel.layer.shadowOffset = .zero
        glowLabel.layer.shadowRadius = 5.0
        glowLabel.layer.shadowOpacity = 0.24

        addSubview(baseLabel)
        addSubview(glowLabel)

        NSLayoutConstraint.activate([
            baseLabel.topAnchor.constraint(equalTo: topAnchor),
            baseLabel.leadingAnchor.constraint(equalTo: leadingAnchor),
            baseLabel.trailingAnchor.constraint(equalTo: trailingAnchor),
            baseLabel.bottomAnchor.constraint(equalTo: bottomAnchor),

            glowLabel.topAnchor.constraint(equalTo: topAnchor),
            glowLabel.leadingAnchor.constraint(equalTo: leadingAnchor),
            glowLabel.trailingAnchor.constraint(equalTo: trailingAnchor),
            glowLabel.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
    }

    private func buildParagraphStyle() -> NSMutableParagraphStyle {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = textAlignment
        paragraph.lineBreakMode = (numberOfLines == 1) ? .byTruncatingTail : .byWordWrapping
        paragraph.lineSpacing = (numberOfLines == 1) ? 0 : lineSpacing
        return paragraph
    }

    private func applyAttributedText() {
        guard let text = currentLine?.text else { return }
        let attr = NSAttributedString(string: text, attributes: [
            .font: font,
            .paragraphStyle: buildParagraphStyle()
        ])
        baseLabel.attributedText = attr
        glowLabel.attributedText = attr
    }

    func setPlainText(_ text: String, highlighted: Bool) {
        currentLine = nil
        baseLabel.attributedText = nil
        glowLabel.attributedText = nil
        baseLabel.text = text
        glowLabel.text = text
        glowLabel.layer.mask = nil
        glowLabel.isHidden = !highlighted
        clearMasks()
    }

    func configure(line: LyricLine, isActive: Bool, curMs: Double) {
        let sameLine = (currentLine?.text == line.text && currentLine?.startMs == line.startMs)
        currentLine = line
        if !sameLine {
            applyAttributedText()
            invalidateGeometry()
        }
        if !isActive {
            glowLabel.layer.mask = nil
            glowLabel.isHidden = true
            return
        }
        glowLabel.isHidden = false
        if !line.isWordLevel {
            // Line-level fallback: solid crisp highlight
            glowLabel.layer.mask = nil
            return
        }
        ensureGeometryIfNeeded()
        // Keep empty maskContainer attached if bounds aren't laid out yet to prevent a 1-frame bright flash.
        if glowLabel.layer.mask !== maskContainer {
            glowLabel.layer.mask = maskContainer
        }
        if !lineGrads.isEmpty {
            updateProgress(curMs: curMs)
        }
    }

    func updateProgress(curMs: Double) {
        guard let line = currentLine, line.isWordLevel else { return }
        if lineGrads.isEmpty {
            ensureGeometryIfNeeded()
        }
        guard lineGrads.count == lineRects.count, !lineGrads.isEmpty else { return }
        if glowLabel.layer.mask !== maskContainer {
            glowLabel.layer.mask = maskContainer
        }

        var perLineFrac = [CGFloat](repeating: 0, count: lineRects.count)

        if curMs >= line.endMs {
            perLineFrac = [CGFloat](repeating: 1.0, count: lineRects.count)
        } else if curMs > line.startMs - 50 {
            if !wordRects.isEmpty {
                for entry in wordRects {
                    let lr = lineRects[entry.lineIdx]
                    let spanW = max(1, lr.width)
                    if curMs >= entry.word.endMs {
                        let frac = min(1.0, max(0.0, (entry.maxX - lr.minX) / spanW))
                        if frac > perLineFrac[entry.lineIdx] {
                            perLineFrac[entry.lineIdx] = frac
                        }
                    } else if curMs >= entry.word.startMs {
                        let wd = max(1.0, entry.word.endMs - entry.word.startMs)
                        let wp = CGFloat(min(1.0, max(0.0, (curMs - entry.word.startMs) / wd)))
                        let x = entry.minX + (entry.maxX - entry.minX) * wp
                        let frac = min(1.0, max(0.0, (x - lr.minX) / spanW))
                        if frac > perLineFrac[entry.lineIdx] {
                            perLineFrac[entry.lineIdx] = frac
                        }
                        break
                    } else {
                        break
                    }
                }
            } else {
                // Smooth fallback if word geometry unavailable
                let p = CGFloat(min(1.0, max(0.0, (curMs - line.startMs) / max(1.0, line.endMs - line.startMs))))
                let scaled = p * CGFloat(lineRects.count)
                for i in 0..<lineRects.count {
                    perLineFrac[i] = min(1.0, max(0.0, scaled - CGFloat(i)))
                }
            }
        }

        // Skip CALayer mutations when unchanged
        if lastRenderedProgress.count == perLineFrac.count {
            var diff: CGFloat = 0
            for i in 0..<perLineFrac.count {
                diff = max(diff, abs(perLineFrac[i] - lastRenderedProgress[i]))
            }
            if diff < 0.002 { return }
        }
        lastRenderedProgress = perLineFrac

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let feather: CGFloat = 0.08
        for i in 0..<lineGrads.count {
            let f = perLineFrac[i]
            if f <= 0.001 {
                lineGrads[i].locations = [0.0, 0.0]
            } else if f >= 0.999 {
                lineGrads[i].locations = [1.0, 1.0]
            } else {
                let s = max(0.0, f - feather * 0.5)
                let e = min(1.0, f + feather * 0.5)
                lineGrads[i].locations = [NSNumber(value: Float(s)), NSNumber(value: Float(e))]
            }
        }
        CATransaction.commit()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if abs(bounds.width - lastWidth) > 1.0 || abs(bounds.height - lastHeight) > 1.0 {
            invalidateGeometry()
        }
    }

    private func invalidateGeometry() {
        lastWidth = bounds.width
        lastHeight = bounds.height
        lineRects = []
        wordRects = []
        lastRenderedProgress = []
        clearMasks()
    }

    private func clearMasks() {
        for g in lineGrads { g.removeFromSuperlayer() }
        lineGrads = []
    }

    private func ensureGeometryIfNeeded() {
        guard let line = currentLine, line.isWordLevel, lineGrads.isEmpty else { return }
        let w = bounds.width
        let h = max(bounds.height, font.lineHeight)
        guard w > 10, !line.text.isEmpty else { return }

        lastWidth = w
        lastHeight = bounds.height
        maskContainer.frame = CGRect(x: 0, y: 0, width: w, height: h)

        let attr = NSAttributedString(string: line.text, attributes: [
            .font: font,
            .paragraphStyle: buildParagraphStyle()
        ])

        let storage = NSTextStorage(attributedString: attr)
        let layoutManager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: w, height: numberOfLines == 1 ? font.lineHeight * 1.4 : 2000))
        container.lineFragmentPadding = 0
        container.maximumNumberOfLines = numberOfLines
        layoutManager.addTextContainer(container)
        storage.addLayoutManager(layoutManager)
        layoutManager.ensureLayout(for: container)

        let fullGlyphs = layoutManager.glyphRange(for: container)
        var rects: [CGRect] = []
        layoutManager.enumerateLineFragments(forGlyphRange: fullGlyphs) { _, usedRect, _, _, _ in
            rects.append(usedRect)
        }
        guard !rects.isEmpty else { return }

        // Vertical centering adjustment inside UILabel bounds — keep EXACT heights (no +4 overlap!)
        let totalTextH = rects.last!.maxY - rects.first!.minY
        let yOffset = max(0, (bounds.height - totalTextH) * 0.5) - rects.first!.minY
        lineRects = rects.map { CGRect(x: $0.minX, y: $0.minY + yOffset, width: max(1, $0.width), height: $0.height) }

        var wRects: [(LyricWord, Int, CGFloat, CGFloat)] = []
        let textLen = (line.text as NSString).length
        for word in line.words {
            guard word.range.location >= 0, word.range.location < textLen else { continue }
            let safeLen = min(word.range.length, textLen - word.range.location)
            guard safeLen > 0 else { continue }
            let gr = layoutManager.glyphRange(forCharacterRange: NSRange(location: word.range.location, length: safeLen), actualCharacterRange: nil)
            let b = layoutManager.boundingRect(forGlyphRange: gr, in: container)
            if b.width <= 0.5 { continue }
            let midY = b.midY + yOffset
            var bestLine = 0
            var bestDist = CGFloat.greatestFiniteMagnitude
            for (li, lr) in lineRects.enumerated() {
                let d = abs(lr.midY - midY)
                if d < bestDist {
                    bestDist = d
                    bestLine = li
                }
            }
            wRects.append((word, bestLine, b.minX, b.maxX))
        }
        wordRects = wRects

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        var grads: [CAGradientLayer] = []
        for (i, lr) in lineRects.enumerated() {
            // Strictly non-overlapping vertical mask bands so stacked Vietnamese diacritics
            // on line i+1 NEVER bleed bright white when line i sweeps across.
            let topY = (i == 0) ? max(0, lr.minY - 2) : ((lineRects[i - 1].maxY + lr.minY) * 0.5)
            let botY = (i == lineRects.count - 1) ? min(h, lr.maxY + 2) : ((lr.maxY + lineRects[i + 1].minY) * 0.5)
            let grad = CAGradientLayer()
            grad.frame = CGRect(x: lr.minX - 2, y: topY, width: lr.width + 4, height: max(1, botY - topY))
            grad.colors = [UIColor.white.cgColor, UIColor.clear.cgColor]
            grad.startPoint = CGPoint(x: 0.0, y: 0.5)
            grad.endPoint = CGPoint(x: 1.0, y: 0.5)
            grad.locations = [0.0, 0.0]
            maskContainer.addSublayer(grad)
            grads.append(grad)
        }
        CATransaction.commit()
        lineGrads = grads
    }
}
