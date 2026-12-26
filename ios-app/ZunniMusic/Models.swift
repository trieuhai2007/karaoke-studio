import Foundation

struct LibraryResponse: Decodable {
    let songs: [SongSummary]
}

struct AvailableResponse: Decodable {
    let ids: [String]
    let total: Int?
}

struct SongSummary: Codable {
    let video_id: String
    let title: String?
    let artist: String?
    let duration: Double?
    let category: String?
    let updated_at: Double?

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? video_id : t
    }

    var displayArtist: String {
        let a = (artist ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return a.isEmpty ? "Unknown Artist" : a
    }

    var langCode: String {
        let c = (category ?? "").lowercased()
        if c == "vi" || c == "en" || c == "kr" || c == "jp" || c == "cn" {
            return c
        }
        let hay = displayTitle + " " + displayArtist
        if hay.range(of: "[\\u{AC00}-\\u{D7AF}]", options: .regularExpression) != nil { return "kr" }
        if hay.range(of: "[\\u{3040}-\\u{30FF}]", options: .regularExpression) != nil { return "jp" }
        if hay.range(of: "[\\u{4E00}-\\u{9FFF}]", options: .regularExpression) != nil { return "cn" }
        if hay.range(of: "[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]", options: [.regularExpression, .caseInsensitive]) != nil {
            return "vi"
        }
        return "en"
    }

    var normalizedSearch: String {
        return TextNorm.normalize(displayTitle + " " + displayArtist)
    }
}

struct SongDetail: Decodable {
    let video_id: String
    let title: String?
    let artist: String?
    let duration: Double?
    let offset_ms: Double?
    let thumbnail: String?
    let music_url: String?
    let original_url: String?
    let ttml: String?
    let lrc: String?
    let category: String?

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? video_id : t
    }

    var displayArtist: String {
        let a = (artist ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return a.isEmpty ? "Unknown Artist" : a
    }

    var playableURLString: String? {
        if let m = music_url, !m.isEmpty { return m }
        if let o = original_url, !o.isEmpty { return o }
        return nil
    }
}

struct LyricWord {
    let startMs: Double
    let endMs: Double
    let text: String
    let range: NSRange
}

struct LyricLine {
    let startMs: Double
    let endMs: Double
    let text: String
    let words: [LyricWord]
    let isBackground: Bool

    var isWordLevel: Bool {
        return !words.isEmpty
    }
}

enum TextNorm {
    static func normalize(_ input: String) -> String {
        let replaced = input
            .lowercased()
            .replacingOccurrences(of: "đ", with: "d")
            .replacingOccurrences(of: "Đ", with: "d")
        let folded = replaced.folding(options: .diacriticInsensitive, locale: Locale(identifier: "vi_VN"))
        let cleaned = folded.replacingOccurrences(of: "[^a-z0-9\\s]+", with: " ", options: .regularExpression)
        return cleaned.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum MoodPreset: String, CaseIterable {
    case auto = "auto"
    case chill = "chill"
    case hype = "hype"
    case love = "love"
    case night = "night"
    case vi = "vi"
    case intl = "intl"

    var label: String {
        switch self {
        case .auto: return "Tự động"
        case .chill: return "Chill / Buồn"
        case .hype: return "Sôi động"
        case .love: return "Tình yêu"
        case .night: return "Đêm muộn"
        case .vi: return "Việt"
        case .intl: return "Quốc tế"
        }
    }

    var keywords: [String] {
        switch self {
        case .chill:
            return ["buon", "co don", "khoc", "chia tay", "nguoi cu", "mua", "nho", "dau", "lac", "xa", "sad", "cry", "miss", "alone", "ballad", "acoustic", "lofi", "slow", "rain", "gone", "hurt"]
        case .hype:
            return ["remix", "edm", "dance", "party", "dj", "rap", "trap", "rock", "upbeat", "summer", "fire", "beat", "vinahouse", "bass", "club"]
        case .love:
            return ["yeu", "thuong", "anh", "em", "tim", "cuoi", "hanh phuc", "mai mai", "hon", "tinh", "love", "heart", "baby", "kiss", "forever", "sweet", "wedding"]
        case .night:
            return ["dem", "khuya", "muon", "ngoi", "trang", "sao", "giac mo", "sleep", "night", "midnight", "moon", "dream", "star", "quiet", "chill", "city"]
        default:
            return []
        }
    }
}

enum LyricsParser {
    static func parse(ttml: String?, lrc: String?) -> [LyricLine] {
        var lines: [LyricLine] = []
        if let rawTtml = ttml, rawTtml.contains("<p") {
            lines = parseTTML(rawTtml)
        }
        if lines.isEmpty, let rawLrc = lrc, !rawLrc.isEmpty {
            if rawLrc.contains("<tt") || rawLrc.contains("<p ") {
                lines = parseTTML(rawLrc)
            } else {
                lines = parseLRC(rawLrc)
            }
        }
        lines.sort { $0.startMs < $1.startMs }
        return lines
    }

    private static func parseTimestampMs(_ raw: String) -> Double {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.contains(":") {
            let parts = s.split(separator: ":").compactMap { Double($0) }
            if parts.count == 3 {
                return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000.0
            } else if parts.count == 2 {
                return (parts[0] * 60 + parts[1]) * 1000.0
            }
        }
        if s.hasSuffix("ms") {
            return Double(s.dropLast(2)) ?? 0
        }
        if s.hasSuffix("s") {
            return (Double(s.dropLast(1)) ?? 0) * 1000.0
        }
        return (Double(s) ?? 0) * 1000.0
    }

    private static func decodeEntities(_ s: String) -> String {
        return s
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&apos;", with: "'")
    }

    private static func stripXmlTags(_ raw: String) -> String {
        let plain = raw.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
        return decodeEntities(plain)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func parseTTML(_ raw: String) -> [LyricLine] {
        var out: [LyricLine] = []
        let pPattern = "<p\\b([^>]*)>([\\s\\S]*?)</p>"
        let attrBeginRe = try? NSRegularExpression(pattern: "\\bbegin=[\"']([^\"']+)[\"']", options: [.caseInsensitive])
        let attrEndRe = try? NSRegularExpression(pattern: "\\bend=[\"']([^\"']+)[\"']", options: [.caseInsensitive])
        let spanRe = try? NSRegularExpression(pattern: "<span\\b([^>]*)>([\\s\\S]*?)</span>", options: [.caseInsensitive])

        guard let pRe = try? NSRegularExpression(pattern: pPattern, options: [.caseInsensitive]) else {
            return out
        }

        let ns = raw as NSString
        let matches = pRe.matches(in: raw, options: [], range: NSRange(location: 0, length: ns.length))
        for m in matches {
            let attrs = ns.substring(with: m.range(at: 1))
            let attrsNs = attrs as NSString
            guard let bm = attrBeginRe?.firstMatch(in: attrs, options: [], range: NSRange(location: 0, length: attrsNs.length)) else {
                continue
            }
            let startMs = parseTimestampMs(attrsNs.substring(with: bm.range(at: 1)))
            let endMs: Double
            if let em = attrEndRe?.firstMatch(in: attrs, options: [], range: NSRange(location: 0, length: attrsNs.length)) {
                endMs = max(startMs + 350, parseTimestampMs(attrsNs.substring(with: em.range(at: 1))))
            } else {
                endMs = startMs + 4000
            }

            let isBgLine = attrs.lowercased().contains("x-bg")
            let rawBody = ns.substring(with: m.range(at: 2))
            // Remove translation / romanization spans cleanly
            let body = rawBody.replacingOccurrences(
                of: "<span[^>]*ttm:role=[\"']x-(?:translation|roman)[\"'][^>]*>[\\s\\S]*?</span>",
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
            let bodyNoBg = body.replacingOccurrences(
                of: "<span[^>]*ttm:role=[\"']x-bg[\"'][^>]*>[\\s\\S]*?</span>",
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )

            // Parse word-level spans while preserving syllable joins (e.g. Mo+tor+ways) and trailing spaces
            var builtText = ""
            var words: [LyricWord] = []
            if let spanRe = spanRe {
                let bNs = bodyNoBg as NSString
                let sMatches = spanRe.matches(in: bodyNoBg, options: [], range: NSRange(location: 0, length: bNs.length))
                if !sMatches.isEmpty {
                    var cursor = 0
                    for sm in sMatches {
                        if sm.range.location > cursor {
                            let gap = decodeEntities(bNs.substring(with: NSRange(location: cursor, length: sm.range.location - cursor)))
                            builtText += gap
                        }
                        let sAttrs = bNs.substring(with: sm.range(at: 1))
                        let sAttrsNs = sAttrs as NSString
                        let sText = decodeEntities(bNs.substring(with: sm.range(at: 2))
                            .replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression))
                        if !sText.isEmpty {
                            let loc = (builtText as NSString).length
                            let len = (sText as NSString).length
                            builtText += sText
                            if let sbm = attrBeginRe?.firstMatch(in: sAttrs, options: [], range: NSRange(location: 0, length: sAttrsNs.length)) {
                                let ws = parseTimestampMs(sAttrsNs.substring(with: sbm.range(at: 1)))
                                let we: Double
                                if let sem = attrEndRe?.firstMatch(in: sAttrs, options: [], range: NSRange(location: 0, length: sAttrsNs.length)) {
                                    we = max(ws + 60, parseTimestampMs(sAttrsNs.substring(with: sem.range(at: 1))))
                                } else {
                                    we = max(ws + 200, endMs)
                                }
                                words.append(LyricWord(startMs: ws, endMs: we, text: sText, range: NSRange(location: loc, length: len)))
                            }
                        }
                        cursor = sm.range.location + sm.range.length
                    }
                    if cursor < bNs.length {
                        builtText += decodeEntities(bNs.substring(with: NSRange(location: cursor, length: bNs.length - cursor)))
                    }
                }
            }

            // Trim leading/trailing whitespace safely while adjusting word ranges
            let finalText: String
            let finalWords: [LyricWord]
            if !words.isEmpty {
                let rawBuilt = builtText as NSString
                var lead = 0
                while lead < rawBuilt.length,
                      let scalar = UnicodeScalar(rawBuilt.character(at: lead)),
                      CharacterSet.whitespacesAndNewlines.contains(scalar) {
                    lead += 1
                }
                let trimmed = builtText.trimmingCharacters(in: .whitespacesAndNewlines)
                let maxLen = (trimmed as NSString).length
                finalText = trimmed
                finalWords = words.compactMap { w in
                    let nLoc = max(0, w.range.location - lead)
                    if nLoc >= maxLen { return nil }
                    let nLen = min(w.range.length, maxLen - nLoc)
                    if nLen <= 0 { return nil }
                    return LyricWord(startMs: w.startMs, endMs: w.endMs, text: w.text, range: NSRange(location: nLoc, length: nLen))
                }
            } else {
                finalText = stripXmlTags(bodyNoBg)
                finalWords = []
            }

            if !finalText.isEmpty {
                out.append(LyricLine(startMs: startMs, endMs: endMs, text: finalText, words: finalWords, isBackground: isBgLine))
            }
        }
        return out
    }

    private static func parseLRC(_ raw: String) -> [LyricLine] {
        var out: [LyricLine] = []
        guard let lineRe = try? NSRegularExpression(pattern: "^\\[(\\d{1,2}):(\\d{2}(?:\\.\\d{1,3})?)\\](.*)$", options: []),
              let wordRe = try? NSRegularExpression(pattern: "<(\\d{1,2}):(\\d{2}(?:\\.\\d{1,3})?)>([^<]+)", options: []) else {
            return out
        }
        let rows = raw.components(separatedBy: CharacterSet.newlines)
        for row in rows {
            let ns = row as NSString
            guard let m = lineRe.firstMatch(in: row, options: [], range: NSRange(location: 0, length: ns.length)) else {
                continue
            }
            let minVal = Double(ns.substring(with: m.range(at: 1))) ?? 0
            let secVal = Double(ns.substring(with: m.range(at: 2))) ?? 0
            let startMs = (minVal * 60.0 + secVal) * 1000.0
            let rawBody = ns.substring(with: m.range(at: 3))

            // Support Enhanced LRC (<mm:ss.xx>word) if present
            let bodyNs = rawBody as NSString
            let wMatches = wordRe.matches(in: rawBody, options: [], range: NSRange(location: 0, length: bodyNs.length))
            if wMatches.count >= 2 {
                var built = ""
                var rawWords: [(Double, String, NSRange)] = []
                for wm in wMatches {
                    let wmMin = Double(bodyNs.substring(with: wm.range(at: 1))) ?? 0
                    let wmSec = Double(bodyNs.substring(with: wm.range(at: 2))) ?? 0
                    let wt = bodyNs.substring(with: wm.range(at: 3))
                    let loc = (built as NSString).length
                    built += wt
                    rawWords.append(((wmMin * 60.0 + wmSec) * 1000.0, wt, NSRange(location: loc, length: (wt as NSString).length)))
                }
                let trimmed = built.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    let maxLen = (trimmed as NSString).length
                    var words: [LyricWord] = []
                    for i in 0..<rawWords.count {
                        let ws = rawWords[i].0
                        let we = (i + 1 < rawWords.count) ? max(ws + 80, rawWords[i + 1].0) : ws + 500
                        let r = rawWords[i].2
                        if r.location < maxLen {
                            let len = min(r.length, maxLen - r.location)
                            if len > 0 {
                                words.append(LyricWord(startMs: ws, endMs: we, text: rawWords[i].1, range: NSRange(location: r.location, length: len)))
                            }
                        }
                    }
                    let lineEnd = words.last?.endMs ?? (startMs + 4000)
                    out.append(LyricLine(startMs: startMs, endMs: max(startMs + 400, lineEnd), text: trimmed, words: words, isBackground: false))
                    continue
                }
            }

            let plain = rawBody
                .replacingOccurrences(of: "<\\d{1,2}:\\d{2}(?:\\.\\d{1,3})?>", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !plain.isEmpty {
                out.append(LyricLine(startMs: startMs, endMs: startMs + 4000, text: plain, words: [], isBackground: false))
            }
        }
        if out.count > 1 {
            for i in 0..<(out.count - 1) {
                let nextStart = max(out[i].startMs + 400, out[i + 1].startMs)
                out[i] = LyricLine(startMs: out[i].startMs, endMs: nextStart, text: out[i].text, words: out[i].words, isBackground: out[i].isBackground)
            }
        }
        return out
    }
}
