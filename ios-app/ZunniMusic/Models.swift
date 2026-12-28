import Foundation

struct LibraryResponse: Decodable {
    let songs: [SongSummary]
}

struct AvailableResponse: Decodable {
    let ids: [String]
    let formats: [String: String]?
    let total: Int?
}

struct TasteProfile: Codable {
    var artistScores: [String: Double] = [:]
    var langScores: [String: Double] = [:]
    var keywordScores: [String: Double] = [:]
    var dislikedIds: Set<String> = []
    var totalPlays: Int = 0
}

private func zmHasRange(_ s: String, _ range: ClosedRange<UInt32>) -> Bool {
    for sc in s.unicodeScalars where range.contains(sc.value) {
        return true
    }
    return false
}
struct UserPlaylist: Codable, Equatable {
    let id: String
    var name: String
    var songIds: [String]
    let createdAt: Double
}

struct FeaturedPlaylist: Codable, Equatable {
    let id: String
    let title: String
    let subtitle: String
    let cover_key: String
    let song_ids: [String]
    let cover_url: String?
    let kicker: String?
    let accent_hex: String?
    let accent_hex_2: String?

    init(
        id: String,
        title: String,
        subtitle: String,
        cover_key: String,
        song_ids: [String],
        cover_url: String? = nil,
        kicker: String? = nil,
        accent_hex: String? = nil,
        accent_hex_2: String? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.cover_key = cover_key
        self.song_ids = song_ids
        self.cover_url = cover_url
        self.kicker = kicker
        self.accent_hex = accent_hex
        self.accent_hex_2 = accent_hex_2
    }
}

struct FeaturedPlaylistsResponse: Decodable {
    let version: Int?
    let updated_at: Double?
    let section_kicker: String?
    let section_title: String?
    let playlists: [FeaturedPlaylist]
}

extension SongSummary {
    var primaryArtistKey: String {
        let raw = displayArtist
        let primary = raw.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? raw
        return TextNorm.normalize(primary.isEmpty ? raw : primary)
    }
}

struct SongSummary: Codable {
    let video_id: String
    let title: String?
    let artist: String?
    let album: String?
    let duration: Double?
    let category: String?
    let updated_at: Double?
    let year: Int?
    let genre: String?
    let track_number: Int?
    let disc_number: Int?

    init(
        video_id: String,
        title: String?,
        artist: String?,
        album: String?,
        duration: Double?,
        category: String?,
        updated_at: Double?,
        year: Int? = nil,
        genre: String? = nil,
        track_number: Int? = nil,
        disc_number: Int? = nil
    ) {
        self.video_id = video_id
        self.title = title
        self.artist = artist
        self.album = album
        self.duration = duration
        self.category = category
        self.updated_at = updated_at
        self.year = year
        self.genre = genre
        self.track_number = track_number
        self.disc_number = disc_number
    }

    static func sortAlbumTracks(_ list: [SongSummary]) -> [SongSummary] {
        return list.sorted { a, b in
            let da = (a.disc_number ?? 0) > 0 ? a.disc_number! : 999
            let db = (b.disc_number ?? 0) > 0 ? b.disc_number! : 999
            if da != db { return da < db }
            let ta = (a.track_number ?? 0) > 0 ? a.track_number! : 999
            let tb = (b.track_number ?? 0) > 0 ? b.track_number! : 999
            if ta != tb { return ta < tb }
            return a.displayTitle.localizedCaseInsensitiveCompare(b.displayTitle) == .orderedAscending
        }
    }

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? video_id : t
    }

    var displayArtist: String {
        let a = (artist ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return a.isEmpty ? "Unknown Artist" : a
    }

    var displayAlbum: String {
        return (album ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var artistAlbumSubtitle: String {
        let alb = displayAlbum
        if alb.isEmpty || alb.lowercased() == displayTitle.lowercased() {
            return displayArtist
        }
        return "\(displayArtist) · \(alb)"
    }

    static let zmKpopArtists: [String] = [
        "twice", "blackpink", "bts", "newjeans", "aespa", "ive", "le sserafim", "stray kids",
        "seventeen", "exo", "bigbang", "iu", "g idle", "red velvet", "itzy", "txt", "enhypen",
        "babymonster", "illit", "kiss of life", "nmixx", "taeyeon", "jungkook", "jennie", "rose",
        "lisa", "jisoo", "stayc", "oh my girl", "mamamoo", "gfriend", "akmu", "heize", "deantrbl",
        "zico", "g dragon", "taeyang", "sunmi", "chungha", "somi", "bibi", "baekhyun", "d o",
        "nct", "shinee", "got7", "monsta x", "ateez", "riize", "boynextdoor", "tws", "zerobaseone"
    ]
    static let zmJpopArtists: [String] = [
        "yoasobi", "kenshi yonezu", "fujii kaze", "ado", "vaundy", "king gnu", "imase", "radwimps",
        "official hige dandism", "aimyon", "lisa", "eve", "tuki", "natori", "creepy nuts", "mrs green apple",
        "yuuri", "back number", "higedan", "yorushika", "zutomayo", "one ok rock", "koda kumi", "utada hikaru"
    ]

    var langCode: String {
        let c = (category ?? "").lowercased()
        let g = (genre ?? "").lowercased()
        if g.contains("k-pop") || g.contains("kpop") || g.contains("korean") { return "kr" }
        if g.contains("j-pop") || g.contains("jpop") || g.contains("japanese") || g.contains("anime") { return "jp" }
        if g.contains("v-pop") || g.contains("vpop") || g.contains("vietnamese") || g.contains("bolero") { return "vi" }
        if g.contains("c-pop") || g.contains("cpop") || g.contains("mandopop") || g.contains("cantopop") { return "cn" }

        let cleanedTitle = displayTitle.replacingOccurrences(
            of: "\\s*[\\(\\[]\\s*(?:cùng với|feat\\.?|ft\\.?)[^\\)\\]]*[\\)\\]]",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let hay = cleanedTitle + " " + displayArtist
        if zmHasRange(hay, 0xAC00...0xD7AF) { return "kr" }
        if zmHasRange(hay, 0x3040...0x30FF) { return "jp" }
        let viChars = CharacterSet(charactersIn: "àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđÀÁẢÃẠĂẮẰẲẴẶÂẤẦẨẪẬÈÉẺẼẸÊẾỀỂỄỆÌÍỈĨỊÒÓỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÙÚỦŨỤƯỨỪỬỮỰỲÝỶỸỴĐ")
        if hay.rangeOfCharacter(from: viChars) != nil {
            return "vi"
        }
        if c == "vi" || c == "en" || c == "kr" || c == "jp" || c == "cn" {
            return c
        }
        if zmHasRange(hay, 0x4E00...0x9FFF) { return "cn" }
        let normA = TextNorm.normalize(displayArtist)
        for k in SongSummary.zmKpopArtists where normA.contains(k) { return "kr" }
        for j in SongSummary.zmJpopArtists where normA.contains(j) { return "jp" }
        return "en"
    }

    /// Lightweight vibe tag inferred from title/album/artist text (no regexes!).
    static func inferVibe(normAll: String, lang: String) -> String {
        let sadKw = ["buon", "co don", "khoc", "chia tay", "nguoi cu", "dau", "lac", "ket thuc", "nuoc mat", "tan vo", "nho em", "nho anh", "xa roi", "sad", "cry", "broken", "goodbye", "alone", "hurt", "miss you", "ballad", "acoustic", "lofi", "slow", "rain", "gone", "end of", "tears"]
        for kw in sadKw where normAll.contains(kw) { return "sad" }
        let upbeatKw = ["remix", "edm", "dance", "party", "dj", "rap", "trap", "rock", "upbeat", "summer", "fire", "beat", "vinahouse", "bass", "club", "pop", "sunrise", "moonlight", "super", "happy", "love dive", "hype", "groovy", "disco", "funk", "energetic", "concert", "hit"]
        for kw in upbeatKw where normAll.contains(kw) { return "upbeat" }
        let nightKw = ["dem", "khuya", "muon", "trang", "sao", "giac mo", "sleep", "night", "midnight", "dream", "quiet", "chill"]
        for kw in nightKw where normAll.contains(kw) { return "night" }
        let loveKw = ["yeu", "thuong", "hanh phuc", "mai mai", "hon", "cuoi", "love", "heart", "sweet", "baby", "kiss", "forever", "wedding"]
        for kw in loveKw where normAll.contains(kw) { return "love" }
        if lang == "kr" { return "upbeat" }
        return "neutral"
    }

    var normalizedSearch: String {
        return TextNorm.normalize(displayTitle + " " + displayArtist + " " + displayAlbum)
    }
}

struct SongDetail: Decodable {
    let video_id: String
    let title: String?
    let artist: String?
    let album: String?
    let duration: Double?
    let offset_ms: Double?
    let thumbnail: String?
    let music_url: String?
    let music_mp3_url: String?
    let original_url: String?
    let instrumental_url: String?
    let ttml: String?
    let lrc: String?
    let category: String?
    let year: Int?
    let genre: String?
    let track_number: Int?
    let disc_number: Int?

    init(
        video_id: String,
        title: String?,
        artist: String?,
        album: String?,
        duration: Double?,
        offset_ms: Double?,
        thumbnail: String?,
        music_url: String?,
        music_mp3_url: String?,
        original_url: String?,
        ttml: String?,
        lrc: String?,
        category: String?,
        year: Int? = nil,
        genre: String? = nil,
        track_number: Int? = nil,
        disc_number: Int? = nil,
        instrumental_url: String? = nil
    ) {
        self.video_id = video_id
        self.title = title
        self.artist = artist
        self.album = album
        self.duration = duration
        self.offset_ms = offset_ms
        self.thumbnail = thumbnail
        self.music_url = music_url
        self.music_mp3_url = music_mp3_url
        self.original_url = original_url
        self.instrumental_url = instrumental_url
        self.ttml = ttml
        self.lrc = lrc
        self.category = category
        self.year = year
        self.genre = genre
        self.track_number = track_number
        self.disc_number = disc_number
    }

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? video_id : t
    }

    var displayArtist: String {
        let a = (artist ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return a.isEmpty ? "Unknown Artist" : a
    }

    var displayAlbum: String {
        return (album ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func playableURLString(preferredFormat: String?, instrumental: Bool = false) -> String? {
        if instrumental {
            if let inst = instrumental_url, !inst.isEmpty { return inst }
            return nil
        }
        if preferredFormat == "mp3" {
            if let mp3 = music_mp3_url, !mp3.isEmpty { return mp3 }
            if let m = music_url, !m.isEmpty { return m }
        } else {
            if let m = music_url, !m.isEmpty { return m }
            if let mp3 = music_mp3_url, !mp3.isEmpty { return mp3 }
        }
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
    let romanization: String?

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

enum Romanizer {
    /// Returns true if text contains Hangul, Hiragana, Katakana, or CJK Unified Ideographs.
    /// Uses pure Unicode scalar checks (100% safe across all iOS 12+ ICU versions).
    static func needsRomanization(_ text: String) -> Bool {
        return zmHasRange(text, 0xAC00...0xD7AF)
            || zmHasRange(text, 0x3040...0x30FF)
            || zmHasRange(text, 0x4E00...0x9FFF)
    }

    private static func japaneseRomaji(_ text: String) -> String {
        let cfStr = text as CFString
        let tok = CFStringTokenizerCreate(
            kCFAllocatorDefault,
            cfStr,
            CFRangeMake(0, CFStringGetLength(cfStr)),
            kCFStringTokenizerUnitWord,
            Locale(identifier: "ja") as CFLocale
        )
        var parts: [String] = []
        var type = CFStringTokenizerAdvanceToNextToken(tok)
        let ns = text as NSString
        while type != [] {
            let r = CFStringTokenizerGetCurrentTokenRange(tok)
            if let lat = CFStringTokenizerCopyCurrentTokenAttribute(tok, kCFStringTokenizerAttributeLatinTranscription) as? String, !lat.isEmpty {
                let cleaned = lat
                    .replacingOccurrences(of: "~tsu", with: "t")
                    .replacingOccurrences(of: "~", with: "")
                parts.append(cleaned)
            } else if r.location >= 0 && r.location + r.length <= ns.length {
                parts.append(ns.substring(with: NSRange(location: r.location, length: r.length)))
            }
            type = CFStringTokenizerAdvanceToNextToken(tok)
        }
        return parts.joined(separator: " ")
    }

    /// Lightweight on-device iOS 12+ transliteration:
    /// - Japanese (Kana/Kanji) -> CFStringTokenizer Romaji
    /// - Korean (Hangul) -> CFStringTransform Latin
    /// - Chinese (Hanzi) -> CFStringTransform Mandarin Latin (Pinyin)
    static func romanize(_ text: String) -> String? {
        guard needsRomanization(text) else { return nil }
        let hasKana = zmHasRange(text, 0x3040...0x30FF)
        let hasHangul = zmHasRange(text, 0xAC00...0xD7AF)
        let rawResult: String
        if hasKana {
            rawResult = japaneseRomaji(text)
        } else if !hasHangul {
            let mutable = NSMutableString(string: text)
            CFStringTransform(mutable, nil, kCFStringTransformMandarinLatin, false)
            rawResult = mutable as String
        } else {
            let mutable = NSMutableString(string: text)
            CFStringTransform(mutable, nil, kCFStringTransformToLatin, false)
            rawResult = mutable as String
        }
        let result = rawResult
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: " ,", with: ",")
            .replacingOccurrences(of: " .", with: ".")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if result.isEmpty || result.lowercased() == text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            return nil
        }
        return result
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
        case .chill: return "Chill"
        case .hype: return "Sôi động"
        case .love: return "Tình yêu"
        case .night: return "Đêm muộn"
        case .vi: return "V-Pop"
        case .intl: return "Quốc tế"
        }
    }

    var subtitle: String {
        switch self {
        case .auto: return "Theo gu nghe"
        case .chill: return "Nhẹ nhàng & sâu lắng"
        case .hype: return "Tăng nhịp năng lượng"
        case .love: return "Giai điệu ngọt ngào"
        case .night: return "Êm dịu cuối ngày"
        case .vi: return "Nhạc Việt chọn lọc"
        case .intl: return "US-UK · K-Pop · J-Pop"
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
        let romanRe = try? NSRegularExpression(pattern: "<span[^>]*ttm:role=[\"']x-roman[\"'][^>]*>([\\s\\S]*?)</span>", options: [.caseInsensitive])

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

            // Extract embedded x-roman before stripping translation/romanization spans
            var extractedRoman: String?
            if let romanRe = romanRe {
                let rbNs = rawBody as NSString
                if let rm = romanRe.firstMatch(in: rawBody, options: [], range: NSRange(location: 0, length: rbNs.length)) {
                    let rTxt = stripXmlTags(rbNs.substring(with: rm.range(at: 1)))
                    if !rTxt.isEmpty { extractedRoman = rTxt }
                }
            }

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
                let roman = extractedRoman ?? Romanizer.romanize(finalText)
                out.append(LyricLine(startMs: startMs, endMs: endMs, text: finalText, words: finalWords, isBackground: isBgLine, romanization: roman))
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
                    out.append(LyricLine(startMs: startMs, endMs: max(startMs + 400, lineEnd), text: trimmed, words: words, isBackground: false, romanization: Romanizer.romanize(trimmed)))
                    continue
                }
            }

            let plain = rawBody
                .replacingOccurrences(of: "<\\d{1,2}:\\d{2}(?:\\.\\d{1,3})?>", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !plain.isEmpty {
                out.append(LyricLine(startMs: startMs, endMs: startMs + 4000, text: plain, words: [], isBackground: false, romanization: Romanizer.romanize(plain)))
            }
        }
        if out.count > 1 {
            for i in 0..<(out.count - 1) {
                let nextStart = max(out[i].startMs + 400, out[i + 1].startMs)
                out[i] = LyricLine(startMs: out[i].startMs, endMs: nextStart, text: out[i].text, words: out[i].words, isBackground: out[i].isBackground, romanization: out[i].romanization)
            }
        }
        return out
    }
}
