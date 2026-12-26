import Foundation

struct LibraryResponse: Decodable {
    let songs: [SongSummary]
}

struct AvailableResponse: Decodable {
    let ids: [String]
    let total: Int?
}

struct SongSummary: Decodable {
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

struct LyricLine {
    let startMs: Double
    let endMs: Double
    let text: String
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
        // Drop translation / romanization spans cleanly
        let noSub = raw.replacingOccurrences(
            of: "<span[^>]*ttm:role=[\"']x-(?:translation|roman)[\"'][^>]*>[\\s\\S]*?</span>",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let plain = noSub.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
        return decodeEntities(plain)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func parseTTML(_ raw: String) -> [LyricLine] {
        var out: [LyricLine] = []
        let pattern = "<p\\b[^>]*begin=[\"']([^\"']+)[\"'](?:[^>]*end=[\"']([^\"']+)[\"'])?[^>]*>([\\s\\S]*?)</p>"
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return out
        }
        let ns = raw as NSString
        let matches = regex.matches(in: raw, options: [], range: NSRange(location: 0, length: ns.length))
        for m in matches {
            let beginStr = ns.substring(with: m.range(at: 1))
            let startMs = parseTimestampMs(beginStr)
            let endMs: Double
            if m.range(at: 2).location != NSNotFound {
                endMs = max(startMs + 400, parseTimestampMs(ns.substring(with: m.range(at: 2))))
            } else {
                endMs = startMs + 4000
            }
            let body = ns.substring(with: m.range(at: 3))
            let text = stripXmlTags(body)
            if !text.isEmpty {
                out.append(LyricLine(startMs: startMs, endMs: endMs, text: text))
            }
        }
        return out
    }

    private static func parseLRC(_ raw: String) -> [LyricLine] {
        var out: [LyricLine] = []
        guard let regex = try? NSRegularExpression(pattern: "^\\[(\\d{1,2}):(\\d{2}(?:\\.\\d{1,3})?)\\](.*)$", options: []) else {
            return out
        }
        let rows = raw.components(separatedBy: CharacterSet.newlines)
        for row in rows {
            let ns = row as NSString
            guard let m = regex.firstMatch(in: row, options: [], range: NSRange(location: 0, length: ns.length)) else {
                continue
            }
            let minVal = Double(ns.substring(with: m.range(at: 1))) ?? 0
            let secVal = Double(ns.substring(with: m.range(at: 2))) ?? 0
            let startMs = (minVal * 60.0 + secVal) * 1000.0
            let body = ns.substring(with: m.range(at: 3))
                .replacingOccurrences(of: "<\\d{1,2}:\\d{2}(?:\\.\\d{1,3})?>", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty {
                out.append(LyricLine(startMs: startMs, endMs: startMs + 4000, text: body))
            }
        }
        if out.count > 1 {
            for i in 0..<(out.count - 1) {
                let nextStart = max(out[i].startMs + 500, out[i + 1].startMs)
                out[i] = LyricLine(startMs: out[i].startMs, endMs: nextStart, text: out[i].text)
            }
        }
        return out
    }
}
