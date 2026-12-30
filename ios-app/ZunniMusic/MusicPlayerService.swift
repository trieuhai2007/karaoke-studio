import AVFoundation
import Foundation
import MediaPlayer
import UIKit

enum RepeatMode: Int {
    case off = 0
    case all = 1
    case one = 2
}

enum PlaybackContext: Equatable {
    case generic
    case album(String)
    case playlist
    case artist(String)
    case radio
}

extension Notification.Name {
    static let zmLibraryUpdated = Notification.Name("zmLibraryUpdated")
    static let zmSongChanged = Notification.Name("zmSongChanged")
    static let zmPlaybackStateChanged = Notification.Name("zmPlaybackStateChanged")
    static let zmProgressUpdated = Notification.Name("zmProgressUpdated")
    static let zmLyricChanged = Notification.Name("zmLyricChanged")
    static let zmArtworkUpdated = Notification.Name("zmArtworkUpdated")
    static let zmStatusMessage = Notification.Name("zmStatusMessage")
    static let zmServerStatusChanged = Notification.Name("zmServerStatusChanged")
    static let zmQueueChanged = Notification.Name("zmQueueChanged")
    static let zmPlaylistsChanged = Notification.Name("zmPlaylistsChanged")
    static let zmBufferingChanged = Notification.Name("zmBufferingChanged")
    static let zmStationChanged = Notification.Name("zmStationChanged")
    static let zmPersonalLibraryChanged = Notification.Name("zmPersonalLibraryChanged")
    static let zmTrendingUpdated = Notification.Name("zmTrendingUpdated")
    static let zmFeaturedPlaylistsChanged = Notification.Name("zmFeaturedPlaylistsChanged")
}

final class MusicPlayerService: NSObject {
    static let shared = MusicPlayerService()

    let baseURL = "https://karaoke-media-gateway.karaohyeah.workers.dev"

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 18
        cfg.timeoutIntervalForResource = 60
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg)
    }()

    private var player: AVPlayer?
    private var fadePlayer: AVPlayer?
    private var fadeTimer: Timer?
    private var crossfadeStartedForId: String?
    private var nextTask: URLSessionDataTask?
    private var preloadedNext: (videoId: String, detail: SongDetail, streamURL: URL, isLocal: Bool, item: AVPlayerItem)?
    private var preloadInFlightId: String?
    private var lockedUpcomingSong: SongSummary?
    private var prefetchedDetails: [String: (detail: SongDetail, fetchedAt: Date)] = [:]
    private var prefetchOrder: [String] = []
    private var prefetchGeneration: Int = 0
    private var prefetchRescheduleWork: DispatchWorkItem?
    private var currentTrackStabilized = false
    private let maxPrefetchUpcoming = 3
    private let signedDetailReuseTTL: TimeInterval = 240 // 4 min (< 8 min Worker signed URL TTL)
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var itemStatusObs: NSKeyValueObservation?
    private var timeControlObs: NSKeyValueObservation?
    private var wasPlayingBeforeInterrupt = false
    private var pendingResumeSeek: Double = 0
    private var lastSavedPosAt: Date = .distantPast
    private var isRestoredPlaceholder = false
    private var currentTask: URLSessionDataTask?
    private var detailRequestToken = UUID()
    private var artworkTask: URLSessionDataTask?
    private let artworkCache = NSCache<NSString, UIImage>()
    private var artistAvatarInflight: [String: [(UIImage?) -> Void]] = [:]
    private var artistAvatarMisses = Set<String>()
    private let artistAvatarLock = NSLock()

    private var sleepTimer: Timer?
    private var sleepFadeTimer: Timer?
    private var sleepEndAt: Date?
    private var sleepEndOfSong: Bool = false

    private(set) var library: [SongSummary] = []
    private(set) var availableIds: Set<String> = []
    private(set) var availableFormats: [String: String] = [:]
    private(set) var currentSong: SongDetail?
    private(set) var currentArtwork: UIImage?
    private(set) var lyrics: [LyricLine] = []
    private(set) var activeLyricIndex: Int = -1
    private(set) var isPlaying: Bool = false
    private(set) var isBuffering: Bool = false
    private(set) var isLoadingTrack: Bool = false
    private(set) var playbackContext: PlaybackContext = .generic
    private var requestedLyricsIds: Set<String> = []
    private var recentSongBag: [String] = []
    private var savedAlbumKeys: Set<String> = []
    private var savedArtistKeys: Set<String> = []
    private var bgCacheWorkItem: DispatchWorkItem?
    private(set) var trendingChartIds: [String] = []
    private(set) var trendingSourceLabel: String = "Apple Music VN Charts"
    private(set) var featuredPlaylists: [FeaturedPlaylist] = []
    private(set) var featuredSectionKicker: String = "PLAYLIST NỔI BẬT"
    private(set) var featuredSectionTitle: String = "Tuyển chọn theo mùa"
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var statusMessage: String = ""
    private(set) var queue: [SongSummary] = []
    private(set) var playlists: [UserPlaylist] = []
    private(set) var recentIds: [String] = []
    private(set) var activeStationName: String? = nil
    private var taste = TasteProfile()
    private var sessionPlayedIds: [String] = []
    private var recentArtistKeys: [String] = []
    private var currentSongPlayedSec: Double = 0
    private var currentSongCompletedRecorded = false
    private let thumbDiskQueue = DispatchQueue(label: "org.karaokestudio.zunnimusic.thumbs", qos: .utility)

    // Precomputed off-main-thread search & browse cache (eliminates lag on iPhone 6 A8!)
    struct SearchEntry {
        let song: SongSummary
        let normTitle: String
        let normArtist: String
        let normAlbum: String
        let normAll: String
        let langCode: String
        let primaryArtistKey: String
        let vibe: String
        let normGenre: String
    }
    private(set) var searchIndex: [SearchEntry] = []
    private(set) var searchById: [String: SearchEntry] = [:]
    private(set) var cachedAlbums: [(name: String, artist: String, representativeId: String, songs: [SongSummary], normKey: String)] = []
    private(set) var cachedArtists: [(name: String, representativeId: String, songs: [SongSummary], normKey: String)] = []
    private let indexBuildQueue = DispatchQueue(label: "org.karaokestudio.zunnimusic.index", qos: .userInitiated)

    private(set) var serverConnected: Bool = false
    private(set) var serverLatencyMs: Int = 0
    private(set) var serverStatusText: String = "Đang kiểm tra kết nối..."

    private var historyIds: [String] = []
    private var favIds: Set<String>
    var shuffleEnabled: Bool = false
    var repeatMode: RepeatMode = .all

    var romanizationEnabled: Bool {
        didSet {
            UserDefaults.standard.set(romanizationEnabled, forKey: "zm_romanization")
            NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
        }
    }

    var autoplayEnabled: Bool {
        didSet {
            UserDefaults.standard.set(autoplayEnabled, forKey: "zm_autoplay")
            NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        }
    }

    var crossfadeSeconds: Int {
        didSet {
            UserDefaults.standard.set(crossfadeSeconds, forKey: "zm_crossfade_sec")
        }
    }

    var currentMood: MoodPreset {
        didSet {
            UserDefaults.standard.set(currentMood.rawValue, forKey: "zm_mood")
        }
    }

    var lockLyricsEnabled: Bool {
        didSet {
            UserDefaults.standard.set(lockLyricsEnabled, forKey: "zm_lock_lyrics")
            pushNowPlayingInfo()
        }
    }

    /// Plays karaoke instrumental.mp3 (no vocals — great for sleep & shower!) while preserving separate cache key (`__inst`).
    var instrumentalMode: Bool {
        didSet {
            guard oldValue != instrumentalMode else { return }
            UserDefaults.standard.set(instrumentalMode, forKey: "zm_instrumental_mode")
            invalidatePreloadedNext()
            switchCurrentTrackAudioMode()
            NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        }
    }

    private func audioCacheKey(for videoId: String, instrumental: Bool? = nil) -> String {
        let useInst = instrumental ?? instrumentalMode
        return useInst ? "\(videoId)__inst" : videoId
    }

    private func switchCurrentTrackAudioMode() {
        guard let cur = currentSong, !cur.video_id.hasPrefix("local:") else { return }
        if isRestoredPlaceholder {
            return
        }
        let resumeAt = currentTime
        let wasPlaying = isPlaying
        let useInst = instrumentalMode
        let cKey = audioCacheKey(for: cur.video_id, instrumental: useInst)
        if let localURL = CacheManager.shared.localFileIfCached(videoId: cKey) {
            hotSwapStream(url: localURL, resumeAt: resumeAt, shouldPlay: wasPlaying, statusText: useInst ? "Đang phát Instrumental (offline)" : "Đang phát bản gốc (offline)")
            return
        }
        if let urlStr = cur.playableURLString(preferredFormat: availableFormats[cur.video_id], instrumental: useInst),
           let remoteURL = URL(string: urlStr) {
            scheduleDeferredBackgroundCache(cacheKey: cKey, remoteURL: remoteURL, delaySec: 3.5)
            hotSwapStream(url: remoteURL, resumeAt: resumeAt, shouldPlay: wasPlaying, statusText: useInst ? "Đang phát bản Instrumental (Beat)" : "")
            return
        }
        isLoadingTrack = true
        setBuffering(true)
        fetchSongDetail(videoId: cur.video_id, retriesLeft: 1) { [weak self] result in
            guard let self = self, self.currentSong?.video_id == cur.video_id else { return }
            self.isLoadingTrack = false
            switch result {
            case .failure(let err):
                self.setBuffering(false)
                if useInst && err.code == 4 {
                    self.setStatus("Bài này chưa có bản Instrumental — giữ nguyên bản gốc.")
                } else {
                    self.setStatus(err.localizedDescription)
                }
            case .success(let (detail, streamURL, isLocal)):
                self.currentSong = detail
                if useInst, !isLocal, detail.playableURLString(preferredFormat: self.availableFormats[detail.video_id], instrumental: true) == nil {
                    self.setBuffering(false)
                    self.setStatus("Bài này chưa có bản Instrumental — giữ nguyên bản gốc.")
                    return
                }
                self.hotSwapStream(url: streamURL, resumeAt: resumeAt, shouldPlay: wasPlaying, statusText: self.instrumentalMode ? (isLocal ? "Đang phát Instrumental (offline)" : "Đang phát bản Instrumental (Beat)") : (isLocal ? "Đang phát từ bộ nhớ máy (0 KB 4G)" : ""))
            }
        }
    }

    private func configurePlayerItem(_ item: AVPlayerItem) {
        item.preferredForwardBufferDuration = 12.0
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = false
    }

    private func hotSwapStream(url: URL, resumeAt: Double, shouldPlay: Bool, statusText: String) {
        cancelCrossfade()
        cancelUpcomingPrefetch()
        currentTrackStabilized = false
        detachPlayerObservers()
        let item = AVPlayerItem(url: url)
        configurePlayerItem(item)
        if let existing = player {
            existing.volume = 1.0
            existing.replaceCurrentItem(with: item)
        } else {
            player = AVPlayer(playerItem: item)
        }
        setStatus(statusText)
        if let p = player {
            attachObservers(to: p, item: item)
        }
        if resumeAt > 1.0 {
            let target = CMTime(seconds: resumeAt, preferredTimescale: 600)
            player?.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if shouldPlay {
            configureAudioSession()
            player?.play()
            isPlaying = true
        } else {
            player?.pause()
            isPlaying = false
        }
        setBuffering(false)
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        pushNowPlayingInfo()
    }

    private static let storeDir: URL = {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        var dir = base.appendingPathComponent("ZunniMusicStore", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? dir.setResourceValues(rv)
        return dir
    }()

    private static let thumbDiskDir: URL = {
        let dir = storeDir.appendingPathComponent("Thumbs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: nil)
        return dir
    }()

    private let catalogCacheURL = storeDir.appendingPathComponent("zm_catalog_cache.json")
    private let availCacheURL = storeDir.appendingPathComponent("zm_available_cache.json")
    private let availFormatsCacheURL = storeDir.appendingPathComponent("zm_available_formats_cache.json")
    private let tasteProfileURL = storeDir.appendingPathComponent("zm_taste_profile.json")
    private let trendingCacheURL = storeDir.appendingPathComponent("zm_trending_cache.json")
    private let featuredCacheURL = storeDir.appendingPathComponent("zm_featured_playlists.json")

    private func thumbFileURL(_ videoId: String) -> URL {
        let safe = videoId.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        return Self.thumbDiskDir.appendingPathComponent("\(safe).jpg")
    }

    private override init() {
        let savedFavs = UserDefaults.standard.stringArray(forKey: "zm_favs") ?? []
        favIds = Set(savedFavs)
        requestedLyricsIds = Set(UserDefaults.standard.stringArray(forKey: "zm_requested_lyrics_ids") ?? [])
        savedAlbumKeys = Set(UserDefaults.standard.stringArray(forKey: "zm_saved_albums") ?? [])
        savedArtistKeys = Set(UserDefaults.standard.stringArray(forKey: "zm_saved_artists") ?? [])
        if let raw = try? Data(contentsOf: trendingCacheURL),
           let ids = try? JSONDecoder().decode([String].self, from: raw) {
            trendingChartIds = ids
        }
        if let k = UserDefaults.standard.string(forKey: "zm_featured_kicker"), !k.isEmpty {
            featuredSectionKicker = k
        }
        if let t = UserDefaults.standard.string(forKey: "zm_featured_title"), !t.isEmpty {
            featuredSectionTitle = t
        }
        if let fRaw = try? Data(contentsOf: featuredCacheURL),
           let decodedFeatured = try? JSONDecoder().decode([FeaturedPlaylist].self, from: fRaw) {
            featuredPlaylists = decodedFeatured
        } else {
            featuredPlaylists = []
        }
        recentIds = UserDefaults.standard.stringArray(forKey: "zm_recent_ids") ?? []
        if let pData = UserDefaults.standard.data(forKey: "zm_user_playlists"),
           let decoded = try? JSONDecoder().decode([UserPlaylist].self, from: pData) {
            playlists = decoded
        }
        let savedMoodRaw = UserDefaults.standard.string(forKey: "zm_mood") ?? "auto"
        currentMood = MoodPreset(rawValue: savedMoodRaw) ?? .auto
        lockLyricsEnabled = UserDefaults.standard.object(forKey: "zm_lock_lyrics") == nil ? true : UserDefaults.standard.bool(forKey: "zm_lock_lyrics")
        instrumentalMode = UserDefaults.standard.bool(forKey: "zm_instrumental_mode")
        autoplayEnabled = UserDefaults.standard.object(forKey: "zm_autoplay") == nil ? true : UserDefaults.standard.bool(forKey: "zm_autoplay")
        romanizationEnabled = UserDefaults.standard.object(forKey: "zm_romanization") == nil ? true : UserDefaults.standard.bool(forKey: "zm_romanization")
        crossfadeSeconds = UserDefaults.standard.object(forKey: "zm_crossfade_sec") == nil ? 3 : UserDefaults.standard.integer(forKey: "zm_crossfade_sec")
        super.init()

        artworkCache.countLimit = 180
        artworkCache.totalCostLimit = 24 * 1024 * 1024
        loadPersistedCatalog()
        restoreLastPlayedSong()
        configureAudioSession()
        configureAudioSessionObservers()
        configureRemoteCommands()
    }

    private func configureAudioSessionObservers() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(handleAudioInterruption(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleAudioRouteChange(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(saveLastPlayedPositionNow), name: UIApplication.willResignActiveNotification, object: nil)
    }

    @objc private func handleAudioInterruption(_ note: Notification) {
        guard let info = note.userInfo,
              let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        DispatchQueue.main.async {
            if type == .began {
                self.wasPlayingBeforeInterrupt = self.isPlaying
                if self.isPlaying { self.pause() }
            } else if type == .ended {
                let optRaw = (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
                let opts = AVAudioSession.InterruptionOptions(rawValue: optRaw)
                if self.wasPlayingBeforeInterrupt && opts.contains(.shouldResume) {
                    self.resume()
                }
                self.wasPlayingBeforeInterrupt = false
            }
        }
    }

    @objc private func handleAudioRouteChange(_ note: Notification) {
        guard let info = note.userInfo,
              let reasonRaw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else { return }
        if reason == .oldDeviceUnavailable {
            // Auto-pause on headphone unplug / Bluetooth disconnect (no speaker blast!)
            DispatchQueue.main.async {
                if self.isPlaying { self.pause() }
            }
        }
    }

    private func persistLastPlayedMeta(song: SongDetail) {
        guard !song.video_id.hasPrefix("local:") else { return }
        let ud = UserDefaults.standard
        ud.set(song.video_id, forKey: "zm_last_song_id")
        ud.set(song.displayTitle, forKey: "zm_last_song_title")
        ud.set(song.displayArtist, forKey: "zm_last_song_artist")
        ud.set(song.displayAlbum, forKey: "zm_last_song_album")
        ud.set(duration, forKey: "zm_last_song_duration")
        ud.set(currentTime, forKey: "zm_last_position")
    }

    @objc private func saveLastPlayedPositionNow() {
        guard let song = currentSong, !song.video_id.hasPrefix("local:") else { return }
        UserDefaults.standard.set(currentTime, forKey: "zm_last_position")
        UserDefaults.standard.set(duration, forKey: "zm_last_song_duration")
    }

    private func restoreLastPlayedSong() {
        let ud = UserDefaults.standard
        guard let vid = ud.string(forKey: "zm_last_song_id"), !vid.isEmpty else { return }
        let t = ud.string(forKey: "zm_last_song_title") ?? vid
        let a = ud.string(forKey: "zm_last_song_artist") ?? "Unknown Artist"
        let alb = ud.string(forKey: "zm_last_song_album") ?? ""
        let dur = ud.double(forKey: "zm_last_song_duration")
        let pos = ud.double(forKey: "zm_last_position")

        currentSong = SongDetail(
            video_id: vid,
            title: t,
            artist: a,
            album: alb,
            duration: dur > 0 ? dur : nil,
            offset_ms: 0,
            thumbnail: nil,
            music_url: nil,
            music_mp3_url: nil,
            original_url: nil,
            ttml: nil,
            lrc: nil,
            category: nil
        )
        duration = dur
        currentTime = max(0, dur > 0 ? min(dur - 2, pos) : pos)
        pendingResumeSeek = currentTime
        isRestoredPlaceholder = true
        if let song = currentSong {
            loadArtwork(for: song)
        }
    }

    private func loadPersistedCatalog() {
        let legacyDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        func readData(primary: URL, legacyName: String) -> Data? {
            if let d = try? Data(contentsOf: primary) { return d }
            if let ld = legacyDir, let d = try? Data(contentsOf: ld.appendingPathComponent(legacyName)) {
                try? d.write(to: primary, options: .atomic)
                return d
            }
            return nil
        }
        if let raw = readData(primary: catalogCacheURL, legacyName: "zm_catalog_cache.json"),
           let decoded = try? JSONDecoder().decode([SongSummary].self, from: raw) {
            library = decoded
        }
        if let raw = readData(primary: availCacheURL, legacyName: "zm_available_cache.json"),
           let decoded = try? JSONDecoder().decode([String].self, from: raw) {
            availableIds = Set(decoded)
        }
        if let raw = readData(primary: availFormatsCacheURL, legacyName: "zm_available_formats_cache.json"),
           let decoded = try? JSONDecoder().decode([String: String].self, from: raw) {
            availableFormats = decoded
        }
        if let raw = try? Data(contentsOf: tasteProfileURL),
           var decoded = try? JSONDecoder().decode(TasteProfile.self, from: raw) {
            // Gentle session decay so old binges (e.g. one artist) never hijack recommendations forever
            decoded.artistScores = decoded.artistScores.compactMapValues { v in
                let d = v * 0.92
                return abs(d) < 0.15 ? nil : d
            }
            decoded.langScores = decoded.langScores.compactMapValues { v in
                let d = v * 0.92
                return abs(d) < 0.15 ? nil : d
            }
            decoded.keywordScores = decoded.keywordScores.compactMapValues { v in
                let d = v * 0.90
                return abs(d) < 0.15 ? nil : d
            }
            taste = decoded
        }
        sessionPlayedIds = recentIds
        rebuildDerivedCachesAsync()
    }

    static func primaryArtistName(from raw: String) -> String {
        if raw.lowercased().hasPrefix("earth, wind & fire") {
            return "Earth, Wind & Fire"
        }
        let prim = raw.replacingOccurrences(
            of: "\\s*(?:,|;|/|\\s&\\s|\\s+x\\s+|\\s+(?:feat\\.?|ft\\.?|with)\\s+).*$",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return prim.isEmpty ? raw : prim
    }

    static func artistCanonicalKey(_ raw: String) -> String {
        var s = raw.replacingOccurrences(of: "\\s*-\\s*topic\\b", with: "", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: "\\b(official|music|channel|vevo|production|productions|entertainment|ent|studio|studios|records|record|audio|media|tv)\\b", with: "", options: [.regularExpression, .caseInsensitive])
        let norm = TextNorm.normalize(s).replacingOccurrences(of: " ", with: "")
        return norm.isEmpty ? TextNorm.normalize(raw).replacingOccurrences(of: " ", with: "") : norm
    }

    func rebuildDerivedCachesAsync() {
        let libSnap = library
        let availSnap = availableIds
        indexBuildQueue.async { [weak self] in
            let playable = availSnap.isEmpty ? libSnap : libSnap.filter { availSnap.contains($0.video_id) }
            var byId: [String: SearchEntry] = [:]
            byId.reserveCapacity(playable.count)
            let entries: [SearchEntry] = playable.map { s in
                let nt = TextNorm.normalize(s.displayTitle)
                let na = TextNorm.normalize(s.displayArtist)
                let nl = TextNorm.normalize(s.displayAlbum)
                let all = "\(nt) \(na) \(nl)"
                let lang = s.langCode
                let aKey = s.primaryArtistKey
                let vibe = SongSummary.inferVibe(normAll: all, lang: lang)
                let normG = TextNorm.normalize(s.genre ?? "")
                let e = SearchEntry(song: s, normTitle: nt, normArtist: na, normAlbum: nl, normAll: all, langCode: lang, primaryArtistKey: aKey, vibe: vibe, normGenre: normG)
                byId[s.video_id] = e
                return e
            }
            var albumGroups: [String: [SongSummary]] = [:]
            var artistGroups: [String: [SongSummary]] = [:]
            var artistVariants: [String: [String: Int]] = [:]
            func hasDiacritic(_ s: String) -> Bool {
                return s.folding(options: .diacriticInsensitive, locale: Locale(identifier: "vi_VN")) != s
            }
            func isAllUpper(_ s: String) -> Bool {
                let letters = s.unicodeScalars.filter { CharacterSet.letters.contains($0) }
                guard letters.count >= 4 else { return false }
                return letters.allSatisfy { CharacterSet.uppercaseLetters.contains($0) }
            }
            for s in playable {
                let alb = s.displayAlbum
                if !alb.isEmpty { albumGroups[alb, default: []].append(s) }
                let cleanA = MusicPlayerService.primaryArtistName(from: s.displayArtist)
                let keyA = MusicPlayerService.artistCanonicalKey(cleanA)
                artistGroups[keyA, default: []].append(s)
                artistVariants[keyA, default: [:]][cleanA, default: 0] += 1
            }
            let builtAlbums = albumGroups.map { (name, items) in
                let ordered = SongSummary.sortAlbumTracks(items)
                let rep = ordered[0]
                let maxY = ordered.reduce(0) { max($0, $1.year ?? 0) }
                return (name: name, artist: rep.displayArtist, representativeId: rep.video_id, songs: ordered, normKey: TextNorm.normalize("\(name) \(rep.displayArtist)"), maxYear: maxY)
            }.sorted {
                if $0.maxYear != $1.maxYear { return $0.maxYear > $1.maxYear }
                if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
                return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }.map { (name: $0.name, artist: $0.artist, representativeId: $0.representativeId, songs: $0.songs, normKey: $0.normKey) }
            let builtArtists = artistGroups.map { (key, items) in
                let variants = artistVariants[key] ?? [:]
                let bestName = variants.sorted { a, b in
                    let aScore = (hasDiacritic(a.key) ? 1000 : 0) + (isAllUpper(a.key) ? -120 : 0) + a.value
                    let bScore = (hasDiacritic(b.key) ? 1000 : 0) + (isAllUpper(b.key) ? -120 : 0) + b.value
                    return aScore > bScore
                }.first?.key ?? items[0].displayArtist
                return (name: bestName, representativeId: items[0].video_id, songs: items, normKey: TextNorm.normalize(bestName))
            }.sorted {
                if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
                return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.searchIndex = entries
                self.searchById = byId
                self.cachedAlbums = builtAlbums
                self.cachedArtists = builtArtists
                NotificationCenter.default.post(name: .zmLibraryUpdated, object: nil)
                self.refreshTrendingCharts()
                self.refreshFeaturedPlaylists()
            }
        }
    }

    private func persistTaste() {
        let snapshot = taste
        let url = tasteProfileURL
        DispatchQueue.global(qos: .utility).async {
            if let data = try? JSONEncoder().encode(snapshot) {
                try? data.write(to: url, options: .atomic)
            }
        }
    }

    private func persistCatalog() {
        let libSnap = library
        let availSnap = Array(availableIds)
        let fmtSnap = availableFormats
        let cURL = catalogCacheURL
        let aURL = availCacheURL
        let fURL = availFormatsCacheURL
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "zm_last_catalog_sync_at")
        DispatchQueue.global(qos: .utility).async {
            if let data = try? JSONEncoder().encode(libSnap) {
                try? data.write(to: cURL, options: .atomic)
            }
            if let data = try? JSONEncoder().encode(availSnap) {
                try? data.write(to: aURL, options: .atomic)
            }
            if let data = try? JSONEncoder().encode(fmtSnap) {
                try? data.write(to: fURL, options: .atomic)
            }
        }
    }

    private func configureAudioSession() {
        do {
            let av = AVAudioSession.sharedInstance()
            try av.setCategory(.playback, mode: .default, options: [])
            try av.setActive(true)
        } catch {
            NSLog("[ZunniMusic] AVAudioSession error: %@", error.localizedDescription)
        }
    }

    private func configureRemoteCommands() {
        let cmd = MPRemoteCommandCenter.shared()
        cmd.playCommand.isEnabled = true
        cmd.playCommand.addTarget { [weak self] _ in self?.resume(); return .success }
        cmd.pauseCommand.isEnabled = true
        cmd.pauseCommand.addTarget { [weak self] _ in self?.pause(); return .success }
        cmd.togglePlayPauseCommand.isEnabled = true
        cmd.togglePlayPauseCommand.addTarget { [weak self] _ in self?.togglePlayPause(); return .success }
        cmd.nextTrackCommand.isEnabled = true
        cmd.nextTrackCommand.addTarget { [weak self] _ in self?.playNext(); return .success }
        cmd.previousTrackCommand.isEnabled = true
        cmd.previousTrackCommand.addTarget { [weak self] _ in self?.playPrevious(); return .success }
        cmd.changePlaybackPositionCommand.isEnabled = true
        cmd.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self?.seek(to: posEvent.positionTime)
            return .success
        }
    }

    // MARK: - Resilient HTTP with auto-retry

    private func getWithRetry(url: URL, retriesLeft: Int = 2, completion: @escaping (Data?, Error?) -> Void) {
        var req = URLRequest(url: url)
        req.setValue("ZunniMusic-iOS12/0.5.2", forHTTPHeaderField: "User-Agent")
        session.dataTask(with: req) { [weak self] data, resp, err in
            if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode), let data = data {
                completion(data, nil)
                return
            }
            if let nsErr = err as NSError?, nsErr.code == NSURLErrorCancelled {
                completion(nil, err)
                return
            }
            let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let isRetryable = (err != nil || statusCode == 0 || statusCode >= 500 || statusCode == 429)
            if retriesLeft > 0 && isRetryable {
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.9) {
                    self?.getWithRetry(url: url, retriesLeft: retriesLeft - 1, completion: completion)
                }
                return
            }
            let outErr = err ?? NSError(domain: "ZunniMusic", code: statusCode, userInfo: [NSLocalizedDescriptionKey: "Server lỗi HTTP \(statusCode)"])
            completion(nil, outErr)
        }.resume()
    }

    func checkServerHealth(completion: ((Bool, Int) -> Void)? = nil) {
        guard let url = URL(string: baseURL + "/api/healthz") else { return }
        let t0 = Date()
        getWithRetry(url: url, retriesLeft: 1) { [weak self] data, err in
            let ms = max(1, Int(Date().timeIntervalSince(t0) * 1000.0))
            let ok = (err == nil && data != nil)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.serverConnected = ok
                self.serverLatencyMs = ms
                self.serverStatusText = ok ? "Đã kết nối · \(ms) ms" : "Mất kết nối server"
                NotificationCenter.default.post(name: .zmServerStatusChanged, object: nil)
                completion?(ok, ms)
            }
        }
    }

    // MARK: - Sleep Timer

    func setSleepTimer(minutes: Int) {
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepFadeTimer?.invalidate()
        sleepFadeTimer = nil
        sleepEndAt = nil
        sleepEndOfSong = false
        player?.volume = 1.0

        if minutes == -1 {
            sleepEndOfSong = true
        } else if minutes > 0 {
            let totalSec = TimeInterval(minutes * 60)
            let end = Date().addingTimeInterval(totalSec)
            sleepEndAt = end
            let fadeLead: TimeInterval = min(10.0, totalSec * 0.25)
            sleepTimer = Timer.scheduledTimer(withTimeInterval: max(0.5, totalSec - fadeLead), repeats: false) { [weak self] _ in
                self?.beginSleepFadeOut(duration: fadeLead)
            }
        }
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
    }

    private func beginSleepFadeOut(duration fadeSec: TimeInterval) {
        sleepTimer = nil
        sleepFadeTimer?.invalidate()
        let start = Date()
        let startVol = player?.volume ?? 1.0
        sleepFadeTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] timer in
            guard let self = self else {
                timer.invalidate()
                return
            }
            let p = min(1.0, max(0.0, Date().timeIntervalSince(start) / max(0.5, fadeSec)))
            self.player?.volume = Float(Double(startVol) * (1.0 - p))
            if p >= 1.0 {
                timer.invalidate()
                self.sleepFadeTimer = nil
                self.sleepEndAt = nil
                self.sleepEndOfSong = false
                self.pause()
                self.player?.volume = 1.0
                self.setStatus("Đã tạm dừng êm dịu theo hẹn giờ ngủ.")
            }
        }
    }

    func sleepTimerLabel() -> String {
        if sleepEndOfSong { return "Hết bài" }
        guard let end = sleepEndAt else { return "Tắt" }
        let rem = max(1, Int(ceil(end.timeIntervalSinceNow / 60.0)))
        return "Còn \(rem)p"
    }

    // MARK: - Data loading

    func refreshCatalog(checkHealth: Bool = true, force: Bool = false) {
        refreshFeaturedPlaylists(force: force)
        let lastSync = UserDefaults.standard.double(forKey: "zm_last_catalog_sync_at")
        let age = Date().timeIntervalSince1970 - lastSync
        // Stale-while-revalidate: skip heavy re-download when cache is fresh (< 30 min) and non-empty
        if !force && !library.isEmpty && !availableIds.isEmpty && lastSync > 0 && age < 1800 {
            if checkHealth { checkServerHealth() }
            return
        }
        if checkHealth {
            checkServerHealth()
        }
        let group = DispatchGroup()
        var fetchedSongs: [SongSummary]?
        var fetchedAvail: Set<String>?
        var fetchedFormats: [String: String]?
        var hadError = false

        group.enter()
        if let url = URL(string: baseURL + "/api/library") {
            getWithRetry(url: url, retriesLeft: 2) { data, err in
                defer { group.leave() }
                guard err == nil, let data = data,
                      let decoded = try? JSONDecoder().decode(LibraryResponse.self, from: data) else {
                    hadError = true
                    return
                }
                fetchedSongs = decoded.songs
            }
        } else {
            group.leave()
        }

        group.enter()
        if let url = URL(string: baseURL + "/api/music/available") {
            getWithRetry(url: url, retriesLeft: 2) { data, err in
                defer { group.leave() }
                guard err == nil, let data = data,
                      let decoded = try? JSONDecoder().decode(AvailableResponse.self, from: data) else {
                    return
                }
                fetchedAvail = Set(decoded.ids)
                fetchedFormats = decoded.formats
            }
        } else {
            group.leave()
        }

        group.notify(queue: .main) { [weak self] in
            guard let self = self else { return }
            let oldLibCount = self.library.count
            let oldAvailCount = self.availableIds.count
            let oldMaxUpd = self.library.reduce(0.0) { max($0, $1.updated_at ?? 0) }
            if let avail = fetchedAvail {
                self.availableIds = avail
            }
            if let fmts = fetchedFormats {
                self.availableFormats = fmts
            }
            if let songs = fetchedSongs {
                self.library = songs
                self.persistCatalog()
                self.serverConnected = true
                NotificationCenter.default.post(name: .zmServerStatusChanged, object: nil)
            } else if hadError && self.library.isEmpty {
                self.setStatus("Không kết nối được server — kéo xuống ở Thư viện để thử lại.")
            } else if hadError {
                self.setStatus("Đang dùng danh sách đã lưu (mất kết nối mạng).")
            }
            let newMaxUpd = self.library.reduce(0.0) { max($0, $1.updated_at ?? 0) }
            let changed = force || oldLibCount != self.library.count || oldAvailCount != self.availableIds.count || oldMaxUpd != newMaxUpd
            if changed {
                self.rebuildDerivedCachesAsync()
            }
        }
    }

    func isAvailable(_ vid: String) -> Bool {
        if availableIds.isEmpty { return true }
        return availableIds.contains(vid)
    }

    func isFavorite(_ vid: String) -> Bool {
        return favIds.contains(vid)
    }

    func isDisliked(_ vid: String) -> Bool {
        return taste.dislikedIds.contains(vid)
    }

    func hasRequestedLyrics(_ vid: String) -> Bool {
        return requestedLyricsIds.contains(vid)
    }

    /// Submits a synced-lyrics request to the shared Cloudflare Worker `/api/shop-requests` (identical to Karaoke Web).
    func requestLyricsAlignment(for song: SongDetail, note: String = "", completion: @escaping (Bool, String) -> Void) {
        guard !song.video_id.isEmpty, !song.video_id.hasPrefix("local:") else {
            completion(false, "Bài nhạc trên máy không hỗ trợ gửi yêu cầu lời.")
            return
        }
        guard let url = URL(string: baseURL + "/api/shop-requests") else {
            completion(false, "Địa chỉ server không hợp lệ.")
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("ZunniMusic-iOS12/0.5.3", forHTTPHeaderField: "User-Agent")
        let body: [String: Any] = [
            "video_id": song.video_id,
            "kind": "align",
            "title": song.displayTitle,
            "artist": song.displayArtist,
            "url": "https://www.youtube.com/watch?v=\(song.video_id)",
            "note": note.isEmpty ? "Yêu cầu từ Zunni Music iOS 12" : note
        ]
        guard let payload = try? JSONSerialization.data(withJSONObject: body) else {
            completion(false, "Không tạo được dữ liệu yêu cầu.")
            return
        }
        req.httpBody = payload
        session.dataTask(with: req) { [weak self] data, resp, err in
            DispatchQueue.main.async {
                if let err = err {
                    completion(false, "Lỗi mạng: \(err.localizedDescription)")
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                guard (200...299).contains(code) else {
                    var msg = "Server lỗi HTTP \(code)"
                    if let d = data,
                       let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                       let detail = obj["detail"] as? String, !detail.isEmpty {
                        msg = detail
                    }
                    completion(false, msg)
                    return
                }
                if let self = self {
                    self.requestedLyricsIds.insert(song.video_id)
                    UserDefaults.standard.set(Array(self.requestedLyricsIds), forKey: "zm_requested_lyrics_ids")
                }
                completion(true, "Đã gửi yêu cầu lời đồng bộ cho \"\(song.displayTitle)\"! Shop sẽ xử lý sớm.")
            }
        }.resume()
    }

    func toggleDislike(_ vid: String) {
        if taste.dislikedIds.contains(vid) {
            taste.dislikedIds.remove(vid)
        } else {
            taste.dislikedIds.insert(vid)
            favIds.remove(vid)
            UserDefaults.standard.set(Array(favIds), forKey: "zm_favs")
            if let s = library.first(where: { $0.video_id == vid }) {
                applyTasteDelta(for: s, weight: -2.0)
            }
        }
        persistTaste()
        NotificationCenter.default.post(name: .zmLibraryUpdated, object: nil)
    }

    func toggleFavorite(_ vid: String) {
        if favIds.contains(vid) {
            favIds.remove(vid)
            if let s = library.first(where: { $0.video_id == vid }) {
                applyTasteDelta(for: s, weight: -1.5)
            }
        } else {
            favIds.insert(vid)
            taste.dislikedIds.remove(vid)
            if let s = library.first(where: { $0.video_id == vid }) {
                applyTasteDelta(for: s, weight: 3.0)
            }
        }
        persistTaste()
        UserDefaults.standard.set(Array(favIds), forKey: "zm_favs")
        NotificationCenter.default.post(name: .zmLibraryUpdated, object: nil)
    }

    private func applyTasteDelta(for song: SongSummary, weight: Double) {
        let aKey = song.primaryArtistKey
        if !aKey.isEmpty {
            taste.artistScores[aKey] = max(-5.0, min(14.0, (taste.artistScores[aKey] ?? 0) + weight))
        }
        let lKey = song.langCode
        taste.langScores[lKey] = max(-5.0, min(14.0, (taste.langScores[lKey] ?? 0) + weight * 0.65))
        let hay = searchById[song.video_id]?.normAll ?? song.normalizedSearch
        for mood in MoodPreset.allCases {
            for kw in mood.keywords where hay.contains(kw) {
                taste.keywordScores[kw] = max(-3.0, min(10.0, (taste.keywordScores[kw] ?? 0) + weight * 0.4))
            }
        }
    }

    private func recordTasteSkipIfQuick() {
        guard let cur = currentSong, !cur.video_id.hasPrefix("local:") else { return }
        if !currentSongCompletedRecorded && currentSongPlayedSec > 2 && currentSongPlayedSec < 20 {
            if let s = library.first(where: { $0.video_id == cur.video_id }) {
                applyTasteDelta(for: s, weight: -1.2)
                persistTaste()
            }
        }
    }

    /// Launches a live Mood Station: sets mood, turns on Autoplay, queues curated tracks, and starts playing!
    func startMoodStation(_ mood: MoodPreset) {
        currentMood = mood
        autoplayEnabled = true
        playbackContext = .radio
        activeStationName = "Đài · \(mood.label)"
        NotificationCenter.default.post(name: .zmStationChanged, object: nil)

        let tracks = recommendedSongs(limit: 25, forMood: mood, useGlobalTaste: false, seedSong: nil)
        guard let first = tracks.first else {
            setStatus("Chưa có bài hát phù hợp cho đài \(mood.label).")
            return
        }
        clearQueue()
        for s in tracks.dropFirst() {
            addToQueue(s)
        }
        loadAndPlay(videoId: first.video_id, context: .radio)
    }

    func startArtistRadio(artistName: String, songs: [SongSummary]) {
        autoplayEnabled = true
        playbackContext = .radio
        activeStationName = "Đài · \(artistName)"
        NotificationCenter.default.post(name: .zmStationChanged, object: nil)

        var pool: [SongSummary] = Array(songs.shuffled().prefix(8))
        let similars = similarArtists(to: artistName, songs: songs, limit: 8)
        for art in similars {
            if let pick = art.songs.shuffled().first {
                pool.append(pick)
            }
            if let pick2 = art.songs.shuffled().dropFirst().first {
                pool.append(pick2)
            }
        }
        pool.shuffle()
        guard let first = pool.first else {
            setStatus("Chưa đủ bài hát cho đài \(artistName).")
            return
        }
        clearQueue()
        for s in pool.dropFirst().prefix(25) {
            addToQueue(s)
        }
        loadAndPlay(videoId: first.video_id, context: .radio)
    }

    struct DailyMixItem {
        let index: Int
        let title: String
        let subtitle: String
        let langCode: String
        let mood: MoodPreset?
        let sampleVideoId: String?
        let color: UIColor
    }

    func dailyMixItems() -> [DailyMixItem] {
        let viVid = searchIndex.first(where: { $0.langCode == "vi" })?.song.video_id
        let krVid = searchIndex.first(where: { $0.langCode == "kr" })?.song.video_id
        let enVid = searchIndex.first(where: { $0.langCode == "en" })?.song.video_id
        let chillVid = searchIndex.first(where: { $0.vibe == "night" || $0.vibe == "sad" })?.song.video_id ?? viVid
        return [
            DailyMixItem(index: 1, title: "Daily Mix 1", subtitle: "V-Pop chọn lọc", langCode: "vi", mood: nil, sampleVideoId: viVid, color: UIColor(red: 0.22, green: 0.46, blue: 0.58, alpha: 1.0)),
            DailyMixItem(index: 2, title: "Daily Mix 2", subtitle: "K-Pop năng động", langCode: "kr", mood: nil, sampleVideoId: krVid, color: UIColor(red: 0.80, green: 0.16, blue: 0.28, alpha: 1.0)),
            DailyMixItem(index: 3, title: "Daily Mix 3", subtitle: "Đêm chill & ngủ ngon", langCode: "vi", mood: .night, sampleVideoId: chillVid, color: UIColor(red: 0.28, green: 0.26, blue: 0.48, alpha: 1.0)),
            DailyMixItem(index: 4, title: "Daily Mix 4", subtitle: "US-UK thịnh hành", langCode: "en", mood: nil, sampleVideoId: enVid, color: UIColor(red: 0.42, green: 0.32, blue: 0.62, alpha: 1.0))
        ]
    }

    func startCategoryStation(langCode: String, label: String) {
        autoplayEnabled = true
        playbackContext = .radio
        activeStationName = "Đài · \(label)"
        NotificationCenter.default.post(name: .zmStationChanged, object: nil)
        let pool = categoryHubSongs(langCode: langCode, limit: 30)
        guard let first = pool.first else {
            setStatus("Chưa có bài hát phù hợp cho \(label).")
            return
        }
        clearQueue()
        for s in pool.dropFirst() {
            addToQueue(s)
        }
        loadAndPlay(videoId: first.video_id, context: .radio)
    }

    func findArtist(named rawName: String) -> (name: String, representativeId: String, songs: [SongSummary])? {
        let primary = MusicPlayerService.primaryArtistName(from: rawName)
        let norm = TextNorm.normalize(primary)
        let canon = MusicPlayerService.artistCanonicalKey(primary)
        guard !norm.isEmpty || !canon.isEmpty else { return nil }
        if !canon.isEmpty, let canonHit = cachedArtists.first(where: { MusicPlayerService.artistCanonicalKey($0.name) == canon }) {
            return (canonHit.name, canonHit.representativeId, canonHit.songs)
        }
        if !norm.isEmpty, let exact = cachedArtists.first(where: { $0.normKey == norm }) {
            return (exact.name, exact.representativeId, exact.songs)
        }
        if !norm.isEmpty, let partial = cachedArtists.first(where: { $0.normKey.contains(norm) || norm.contains($0.normKey) }) {
            return (partial.name, partial.representativeId, partial.songs)
        }
        return nil
    }

    func categoryHubSongs(langCode: String, limit: Int = 24) -> [SongSummary] {
        let pool: [SearchEntry]
        if langCode == "mix" {
            return recommendedSongs(limit: limit, forMood: .auto, useGlobalTaste: true, seedSong: nil)
        } else {
            pool = searchIndex.filter { $0.langCode == langCode && !taste.dislikedIds.contains($0.song.video_id) }
        }
        let scored = pool.map { e -> (SearchEntry, Double) in
            var score = Double.random(in: 0...1.8)
            if let aAff = taste.artistScores[e.primaryArtistKey] {
                score += min(3.0, max(-2.5, aAff * 0.5))
            }
            if isFavorite(e.song.video_id) { score += 1.6 }
            if CacheManager.shared.isCached(videoId: e.song.video_id) { score += 0.4 }
            if (e.song.year ?? 0) >= 2022 { score += 0.6 }
            if recentIds.prefix(12).contains(e.song.video_id) { score -= 1.8 }
            return (e, score)
        }.sorted { $0.1 > $1.1 }
        var out: [SongSummary] = []
        var counts: [String: Int] = [:]
        for (e, _) in scored {
            if (counts[e.primaryArtistKey] ?? 0) >= 2 { continue }
            counts[e.primaryArtistKey, default: 0] += 1
            out.append(e.song)
            if out.count >= limit { break }
        }
        return out
    }

    func categoryHubAlbums(langCode: String, limit: Int = 14) -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        if langCode == "mix" {
            return Array(allAlbums().prefix(limit))
        }
        let filtered = cachedAlbums.filter { alb in
            let firstLang = alb.songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "en"
            return firstLang == langCode
        }
        return filtered.prefix(limit).map { ($0.name, $0.artist, $0.representativeId, $0.songs) }
    }

    func categoryHubArtists(langCode: String, limit: Int = 14) -> [(name: String, representativeId: String, songs: [SongSummary])] {
        if langCode == "mix" {
            return Array(allArtists().prefix(limit))
        }
        let filtered = cachedArtists.filter { art in
            let firstLang = art.songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "en"
            return firstLang == langCode
        }
        return filtered.prefix(limit).map { ($0.name, $0.representativeId, $0.songs) }
    }

    func relatedAlbums(forAlbumName albumName: String, artist: String, songs: [SongSummary], limit: Int = 10) -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        let normAlb = TextNorm.normalize(albumName)
        let normArt = TextNorm.normalize(artist.split(separator: ",").first.map { String($0) } ?? artist)
        let seedLang = songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "vi"
        let seedGenre = TextNorm.normalize(songs.compactMap { $0.genre }.first(where: { !$0.isEmpty }) ?? "")
        let seedYear = songs.reduce(0) { max($0, $1.year ?? 0) }

        let scored = cachedAlbums.compactMap { alb -> ((String, String, String, [SongSummary]), Double)? in
            if TextNorm.normalize(alb.name) == normAlb { return nil }
            var score = Double.random(in: 0...0.8)
            let albArt = TextNorm.normalize(alb.artist.split(separator: ",").first.map { String($0) } ?? alb.artist)
            let albLang = alb.songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "en"
            let albGenre = TextNorm.normalize(alb.songs.compactMap { $0.genre }.first(where: { !$0.isEmpty }) ?? "")
            let albYear = alb.songs.reduce(0) { max($0, $1.year ?? 0) }

            if !normArt.isEmpty && albArt == normArt { score += 10.0 }
            if albLang == seedLang { score += 4.5 }
            if !seedGenre.isEmpty && !albGenre.isEmpty && (albGenre.contains(seedGenre) || seedGenre.contains(albGenre)) { score += 2.6 }
            if seedYear > 0 && albYear > 0 && abs(albYear - seedYear) <= 4 { score += 1.4 }
            if alb.songs.count >= 4 { score += 0.9 }
            if let aAff = taste.artistScores[albArt] { score += min(1.8, max(-1.5, aAff * 0.3)) }
            return ((alb.name, alb.artist, alb.representativeId, alb.songs), score)
        }.sorted { $0.1 > $1.1 }

        return scored.prefix(limit).map { (name: $0.0.0, artist: $0.0.1, representativeId: $0.0.2, songs: $0.0.3) }
    }

    func recommendationReasonText() -> String {
        let topArtists = taste.artistScores
            .filter { $0.value > 0.8 }
            .sorted { $0.value > $1.value }
            .prefix(2)
            .map { $0.key }
        let topLang = taste.langScores
            .filter { $0.value > 0.5 }
            .sorted { $0.value > $1.value }
            .first?.key
        let langLabel: String
        switch topLang {
        case "vi": langLabel = "V-Pop"
        case "en": langLabel = "US-UK"
        case "kr": langLabel = "K-Pop"
        case "jp": langLabel = "J-Pop"
        case "cn": langLabel = "C-Pop"
        default: langLabel = ""
        }
        if !topArtists.isEmpty {
            let names = topArtists.compactMap { key in
                library.first(where: { $0.primaryArtistKey == key })?.displayArtist.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            }
            if !names.isEmpty {
                let suffix = langLabel.isEmpty ? "" : " · \(langLabel)"
                return "Vì bạn nghe nhiều \(names.joined(separator: ", "))\(suffix)"
            }
        }
        if !langLabel.isEmpty {
            return "Tổng hợp theo gu \(langLabel) gần đây của bạn"
        }
        return "Tuyển chọn thông minh theo xu hướng nghe"
    }

    func currentAlbumName() -> String {
        if let alb = currentSong?.displayAlbum, !alb.isEmpty {
            return alb
        }
        if let vid = currentSong?.video_id,
           let s = library.first(where: { $0.video_id == vid }),
           !s.displayAlbum.isEmpty {
            return s.displayAlbum
        }
        return ""
    }

    func currentArtistAlbumText() -> String {
        let artist = currentSong?.displayArtist ?? "Chưa có nghệ sĩ"
        let album = currentAlbumName()
        if album.isEmpty || album.lowercased() == (currentSong?.displayTitle ?? "").lowercased() {
            return artist
        }
        return "\(artist) · \(album)"
    }

    // MARK: - Queue & ∞ Autoplay

    func addToQueue(_ song: SongSummary, playNext: Bool = false) {
        queue.removeAll { $0.video_id == song.video_id }
        if playNext {
            queue.insert(song, at: 0)
            invalidatePreloadedNext()
        } else {
            queue.append(song)
            if queue.count == 1 { invalidatePreloadedNext() }
        }
        rescheduleUpcomingPrefetchIfStable()
        NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
    }

    func removeFromQueue(at index: Int) {
        guard index >= 0 && index < queue.count else { return }
        let removed = queue.remove(at: index)
        if preloadedNext?.videoId == removed.video_id || lockedUpcomingSong?.video_id == removed.video_id {
            invalidatePreloadedNext()
        }
        rescheduleUpcomingPrefetchIfStable()
        NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
    }

    func removeFromQueue(videoId: String) {
        guard let idx = queue.firstIndex(where: { $0.video_id == videoId }) else { return }
        removeFromQueue(at: idx)
    }

    func moveQueueItem(from src: Int, to dst: Int) {
        guard src >= 0 && src < queue.count, dst >= 0 && dst < queue.count, src != dst else { return }
        let item = queue.remove(at: src)
        queue.insert(item, at: dst)
        if src == 0 || dst == 0 { invalidatePreloadedNext() }
        rescheduleUpcomingPrefetchIfStable()
        NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
    }

    func clearQueue() {
        queue.removeAll()
        invalidatePreloadedNext()
        cancelUpcomingPrefetch()
        NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
    }

    func playQueueItem(at index: Int) {
        guard index >= 0 && index < queue.count else { return }
        let picked = queue[index]
        let nextCtx: PlaybackContext
        if case .album(let albName) = playbackContext,
           TextNorm.normalize(picked.displayAlbum) == TextNorm.normalize(albName) {
            nextCtx = .album(albName)
        } else {
            nextCtx = .generic
        }
        queue.removeFirst(index + 1)
        NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
        loadAndPlay(videoId: picked.video_id, context: nextCtx)
    }

    // MARK: - Custom Playlists (local persistence)

    private func savePlaylists() {
        if let data = try? JSONEncoder().encode(playlists) {
            UserDefaults.standard.set(data, forKey: "zm_user_playlists")
        }
        NotificationCenter.default.post(name: .zmPlaylistsChanged, object: nil)
    }

    @discardableResult
    func createPlaylist(name: String) -> UserPlaylist {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let pl = UserPlaylist(
            id: UUID().uuidString,
            name: trimmed.isEmpty ? "Playlist mới" : trimmed,
            songIds: [],
            createdAt: Date().timeIntervalSince1970
        )
        playlists.insert(pl, at: 0)
        savePlaylists()
        return pl
    }

    func renamePlaylist(id: String, name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = playlists.firstIndex(where: { $0.id == id }) else { return }
        playlists[idx].name = trimmed
        savePlaylists()
    }

    func deletePlaylist(id: String) {
        playlists.removeAll { $0.id == id }
        savePlaylists()
    }

    func addSong(_ videoId: String, toPlaylist id: String) {
        guard let idx = playlists.firstIndex(where: { $0.id == id }) else { return }
        if !playlists[idx].songIds.contains(videoId) {
            playlists[idx].songIds.append(videoId)
            savePlaylists()
        }
    }

    func removeSong(_ videoId: String, fromPlaylist id: String) {
        guard let idx = playlists.firstIndex(where: { $0.id == id }) else { return }
        playlists[idx].songIds.removeAll { $0 == videoId }
        savePlaylists()
    }

    func recentSongs(limit: Int = 12) -> [SongSummary] {
        var out: [SongSummary] = []
        let byId = Dictionary(uniqueKeysWithValues: library.map { ($0.video_id, $0) })
        for vid in recentIds {
            if let s = byId[vid], isAvailable(vid) {
                out.append(s)
                if out.count >= limit { break }
            }
        }
        return out
    }

    func allAlbums() -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        if !cachedAlbums.isEmpty {
            return cachedAlbums.map { ($0.name, $0.artist, $0.representativeId, $0.songs) }
        }
        var groups: [String: [SongSummary]] = [:]
        for s in library where isAvailable(s.video_id) {
            let alb = s.displayAlbum
            guard !alb.isEmpty else { continue }
            groups[alb, default: []].append(s)
        }
        return groups.map { (name, items) in
            let ordered = SongSummary.sortAlbumTracks(items)
            let rep = ordered[0]
            return (name: name, artist: rep.displayArtist, representativeId: rep.video_id, songs: ordered)
        }.sorted {
            if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
            return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
    }

    func topAlbums(limit: Int = 14) -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        return Array(allAlbums().prefix(limit))
    }

    /// True "Recently Added" albums sorted by newest updated_at timestamp.
    func recentlyAddedAlbums(limit: Int = 12) -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        var groups: [String: (songs: [SongSummary], maxUpdated: Double)] = [:]
        for s in library where isAvailable(s.video_id) {
            let alb = s.displayAlbum
            guard !alb.isEmpty else { continue }
            let ts = s.updated_at ?? 0
            if var existing = groups[alb] {
                existing.songs.append(s)
                if ts > existing.maxUpdated { existing.maxUpdated = ts }
                groups[alb] = existing
            } else {
                groups[alb] = (songs: [s], maxUpdated: ts)
            }
        }
        return groups.map { (name, val) in
            let rep = val.songs[0]
            return (name: name, artist: rep.displayArtist, representativeId: rep.video_id, songs: val.songs, maxUpdated: val.maxUpdated)
        }.sorted {
            if $0.maxUpdated != $1.maxUpdated { return $0.maxUpdated > $1.maxUpdated }
            return $0.songs.count > $1.songs.count
        }.prefix(limit).map { (name: $0.name, artist: $0.artist, representativeId: $0.representativeId, songs: $0.songs) }
    }

    func downloadSongOffline(_ song: SongSummary, completion: ((Bool) -> Void)? = nil) {
        if CacheManager.shared.isCached(videoId: song.video_id) {
            completion?(true)
            return
        }
        fetchSongDetail(videoId: song.video_id, token: nil, retriesLeft: 1) { result in
            switch result {
            case .failure:
                completion?(false)
            case .success(let (_, url, isLocal)):
                if isLocal {
                    completion?(true)
                } else {
                    CacheManager.shared.downloadNow(videoId: song.video_id, remoteURL: url, bypassLimit: true, completion: completion)
                }
            }
        }
    }

    func downloadSongsOffline(_ songs: [SongSummary], progress: ((Int, Int) -> Void)? = nil, completion: ((Int, Int) -> Void)? = nil) {
        let targets = songs.filter { !CacheManager.shared.isCached(videoId: $0.video_id) }
        guard !targets.isEmpty else {
            completion?(0, 0)
            return
        }
        var ok = 0
        var idx = 0
        func next() {
            if idx >= targets.count {
                DispatchQueue.main.async { completion?(ok, targets.count) }
                return
            }
            let s = targets[idx]
            idx += 1
            DispatchQueue.main.async { progress?(idx, targets.count) }
            downloadSongOffline(s) { success in
                if success { ok += 1 }
                next()
            }
        }
        next()
    }

    func playLocalTrack(_ track: LocalTrack) {
        cancelCrossfade()
        currentTask?.cancel()
        detailRequestToken = UUID()
        isRestoredPlaceholder = false
        pendingResumeSeek = 0
        crossfadeStartedForId = nil
        isLoadingTrack = false
        setBuffering(false)

        let detail = SongDetail(
            video_id: "local:\(track.persistentId)",
            title: track.title,
            artist: track.artist,
            album: track.album,
            duration: track.duration,
            offset_ms: 0,
            thumbnail: nil,
            music_url: nil,
            music_mp3_url: nil,
            original_url: nil,
            ttml: nil,
            lrc: nil,
            category: nil
        )
        currentSong = detail
        currentArtwork = track.artwork
        lyrics = []
        activeLyricIndex = -1
        currentTime = 0
        duration = track.duration
        setStatus("Đang phát nhạc trên thiết bị")
        setupMainPlayer(with: track.assetURL)
        NotificationCenter.default.post(name: .zmSongChanged, object: nil)
        NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
        NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
        pushNowPlayingInfo()
    }

    func allArtists() -> [(name: String, representativeId: String, songs: [SongSummary])] {
        if !cachedArtists.isEmpty {
            return cachedArtists.map { ($0.name, $0.representativeId, $0.songs) }
        }
        var groups: [String: [SongSummary]] = [:]
        var displayName: [String: String] = [:]
        for s in library where isAvailable(s.video_id) {
            let raw = s.displayArtist
            let primary = raw.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? raw
            let clean = primary.isEmpty ? raw : primary
            let key = clean.lowercased()
            if displayName[key] == nil { displayName[key] = clean }
            groups[key, default: []].append(s)
        }
        return groups.map { (key, items) in
            let rep = items[0]
            return (name: displayName[key] ?? rep.displayArtist, representativeId: rep.video_id, songs: items)
        }.sorted {
            if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
            return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
    }

    func topArtists(limit: Int = 14) -> [(name: String, representativeId: String, songs: [SongSummary])] {
        return Array(allArtists().prefix(limit))
    }

    func favoriteSongs() -> [SongSummary] {
        return library.filter { favIds.contains($0.video_id) && isAvailable($0.video_id) }
    }

    func playableSongs() -> [SongSummary] {
        return availableIds.isEmpty ? library : library.filter { availableIds.contains($0.video_id) }
    }

    func scheduleDeferredBackgroundCache(cacheKey: String, remoteURL: URL, delaySec: Double = 3.5) {
        bgCacheWorkItem?.cancel()
        let work = DispatchWorkItem {
            CacheManager.shared.cacheInBackground(videoId: cacheKey, remoteURL: remoteURL)
        }
        bgCacheWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delaySec, execute: work)
    }

    // MARK: - Personal Library (Saved Albums & Artists — lightweight Apple Music style!)

    func isAlbumSaved(_ name: String) -> Bool {
        return savedAlbumKeys.contains(TextNorm.normalize(name))
    }

    func toggleSaveAlbum(_ name: String) {
        let k = TextNorm.normalize(name)
        guard !k.isEmpty else { return }
        if savedAlbumKeys.contains(k) { savedAlbumKeys.remove(k) }
        else { savedAlbumKeys.insert(k) }
        UserDefaults.standard.set(Array(savedAlbumKeys), forKey: "zm_saved_albums")
        NotificationCenter.default.post(name: .zmPersonalLibraryChanged, object: nil)
    }

    func isArtistSaved(_ name: String) -> Bool {
        return savedArtistKeys.contains(TextNorm.normalize(name))
    }

    func toggleSaveArtist(_ name: String) {
        let k = TextNorm.normalize(name)
        guard !k.isEmpty else { return }
        if savedArtistKeys.contains(k) { savedArtistKeys.remove(k) }
        else { savedArtistKeys.insert(k) }
        UserDefaults.standard.set(Array(savedArtistKeys), forKey: "zm_saved_artists")
        NotificationCenter.default.post(name: .zmPersonalLibraryChanged, object: nil)
    }

    func savedAlbumsList() -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        return allAlbums().filter { savedAlbumKeys.contains(TextNorm.normalize($0.name)) }
    }

    func savedArtistsList() -> [(name: String, representativeId: String, songs: [SongSummary])] {
        return allArtists().filter { savedArtistKeys.contains(TextNorm.normalize($0.name)) }
    }

    // MARK: - Artist Page Helpers (Top Songs / Albums / Similar Artists)

    func artistTopSongs(songs: [SongSummary], limit: Int = 6) -> [SongSummary] {
        return songs.sorted { a, b in
            let fa = isFavorite(a.video_id) ? 3 : 0
            let fb = isFavorite(b.video_id) ? 3 : 0
            let ca = CacheManager.shared.isCached(videoId: a.video_id) ? 1 : 0
            let cb = CacheManager.shared.isCached(videoId: b.video_id) ? 1 : 0
            let ra = recentIds.contains(a.video_id) ? 1 : 0
            let rb = recentIds.contains(b.video_id) ? 1 : 0
            let ya = a.year ?? 0
            let yb = b.year ?? 0
            let sa = fa + ca + ra
            let sb = fb + cb + rb
            if sa != sb { return sa > sb }
            if ya != yb { return ya > yb }
            return a.displayTitle.localizedCaseInsensitiveCompare(b.displayTitle) == .orderedAscending
        }.prefix(limit).map { $0 }
    }

    func artistAlbums(artistName: String, songs: [SongSummary]) -> [(name: String, artist: String, representativeId: String, songs: [SongSummary])] {
        var groups: [String: [SongSummary]] = [:]
        for s in songs {
            let alb = s.displayAlbum
            guard !alb.isEmpty else { continue }
            groups[alb, default: []].append(s)
        }
        return groups.map { (name, items) in
            let ordered = SongSummary.sortAlbumTracks(items)
            let rep = ordered[0]
            let maxY = ordered.reduce(0) { max($0, $1.year ?? 0) }
            return (name: name, artist: artistName, representativeId: rep.video_id, songs: ordered, maxY: maxY)
        }.sorted {
            if $0.maxY != $1.maxY { return $0.maxY > $1.maxY }
            if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
            return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }.map { (name: $0.name, artist: $0.artist, representativeId: $0.representativeId, songs: $0.songs) }
    }

    func similarArtists(to artistName: String, songs: [SongSummary], limit: Int = 10) -> [(name: String, representativeId: String, songs: [SongSummary])] {
        let normSelf = TextNorm.normalize(artistName)
        let seedLang = songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "vi"
        let seedGenre = TextNorm.normalize(songs.compactMap { $0.genre }.first(where: { !$0.isEmpty }) ?? "")
        let seedYear = songs.reduce(0) { max($0, $1.year ?? 0) }

        let scored = cachedArtists.compactMap { art -> ((String, String, [SongSummary]), Double)? in
            if art.normKey == normSelf { return nil }
            let aLang = art.songs.first.flatMap { searchById[$0.video_id]?.langCode ?? $0.langCode } ?? "en"
            let aGenre = TextNorm.normalize(art.songs.compactMap { $0.genre }.first(where: { !$0.isEmpty }) ?? "")
            let aYear = art.songs.reduce(0) { max($0, $1.year ?? 0) }
            var score = Double.random(in: 0...0.8)
            if aLang == seedLang { score += 5.0 }
            else if seedLang != "vi" && aLang != "vi" { score += 1.5 }
            else { score -= 4.0 }
            if !seedGenre.isEmpty && !aGenre.isEmpty && (aGenre.contains(seedGenre) || seedGenre.contains(aGenre)) { score += 2.6 }
            if seedYear > 0 && aYear > 0 && abs(aYear - seedYear) <= 4 { score += 1.2 }
            score += min(2.5, Double(art.songs.count) * 0.08)
            return ((art.name, art.representativeId, art.songs), score)
        }.sorted { $0.1 > $1.1 }

        return scored.prefix(limit).map { (name: $0.0.0, representativeId: $0.0.1, songs: $0.0.2) }
    }

    // MARK: - Public Streaming Charts (Apple Music RSS VN -> Deezer Chart fallback, matched to library!)

    func trendingChartSongs(limit: Int = 14) -> [SongSummary] {
        guard !trendingChartIds.isEmpty else { return [] }
        var out: [SongSummary] = []
        for vid in trendingChartIds {
            if let s = searchById[vid]?.song ?? library.first(where: { $0.video_id == vid && isAvailable($0.video_id) }) {
                out.append(s)
                if out.count >= limit { break }
            }
        }
        return out
    }

    func refreshTrendingCharts(force: Bool = false) {
        let last = UserDefaults.standard.double(forKey: "zm_last_charts_sync_at")
        let age = Date().timeIntervalSince1970 - last
        if !force && !trendingChartIds.isEmpty && age < 21600 {
            return
        }
        guard !searchIndex.isEmpty else { return }

        // Try Apple Music RSS Top Songs VN (free, public, no API key required)
        guard let rssURL = URL(string: "https://rss.applemarketingtools.com/api/v2/vn/music/most-played/35/songs.json") else { return }
        let idxSnap = searchIndex
        getWithRetry(url: rssURL, retriesLeft: 1) { [weak self] data, err in
            guard let self = self else { return }
            var matchedIds: [String] = []
            if err == nil, let data = data,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let feed = obj["feed"] as? [String: Any],
               let results = feed["results"] as? [[String: Any]] {
                matchedIds = self.matchChartEntries(results.map {
                    (title: ($0["name"] as? String) ?? "", artist: ($0["artistName"] as? String) ?? "")
                }, against: idxSnap)
            }
            if matchedIds.count >= 6 {
                self.saveTrending(ids: matchedIds, label: "Apple Music VN Charts")
                return
            }
            // Fallback: Deezer Global Chart API (public, free)
            guard let dzURL = URL(string: "https://api.deezer.com/chart/0/tracks?limit=50") else { return }
            self.getWithRetry(url: dzURL, retriesLeft: 1) { [weak self] dData, dErr in
                guard let self = self, dErr == nil, let dData = dData,
                      let dObj = try? JSONSerialization.jsonObject(with: dData) as? [String: Any],
                      let tracks = dObj["data"] as? [[String: Any]] else { return }
                let pairs = tracks.map { t -> (title: String, artist: String) in
                    let art = (t["artist"] as? [String: Any])?["name"] as? String ?? ""
                    return (title: (t["title"] as? String) ?? "", artist: art)
                }
                let dzIds = self.matchChartEntries(pairs, against: idxSnap)
                if !dzIds.isEmpty {
                    self.saveTrending(ids: dzIds, label: "Deezer Global Charts")
                }
            }
        }
    }

    private func matchChartEntries(_ pairs: [(title: String, artist: String)], against idx: [SearchEntry]) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        for (rawT, rawA) in pairs {
            let nt = TextNorm.normalize(rawT)
            let na = TextNorm.normalize(rawA.split(separator: ",").first.map(String.init) ?? rawA)
            guard !nt.isEmpty else { continue }
            if let hit = idx.first(where: { $0.normTitle == nt && (na.isEmpty || $0.normArtist.contains(na) || na.contains($0.normArtist)) })
                ?? idx.first(where: { $0.normTitle == nt }) {
                if !seen.contains(hit.song.video_id) {
                    seen.insert(hit.song.video_id)
                    out.append(hit.song.video_id)
                }
            }
        }
        return out
    }

    private func saveTrending(ids: [String], label: String) {
        let url = trendingCacheURL
        DispatchQueue.global(qos: .utility).async {
            if let data = try? JSONEncoder().encode(ids) {
                try? data.write(to: url, options: .atomic)
            }
        }
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "zm_last_charts_sync_at")
        DispatchQueue.main.async {
            self.trendingChartIds = ids
            self.trendingSourceLabel = label
            NotificationCenter.default.post(name: .zmTrendingUpdated, object: nil)
        }
    }

    // MARK: - Featured / Editorial Playlists (100% Server-Driven — zero hardcoded song IDs)

    func refreshFeaturedPlaylists(force: Bool = false) {
        let last = UserDefaults.standard.double(forKey: "zm_last_featured_sync_at")
        let age = Date().timeIntervalSince1970 - last
        if !force && !featuredPlaylists.isEmpty && last > 0 && age < 900 {
            return
        }
        let suffix = force ? "?refresh=1" : ""
        guard let url = URL(string: baseURL + "/api/featured-playlists" + suffix) else { return }
        getWithRetry(url: url, retriesLeft: 0) { [weak self] data, err in
            guard let self = self, err == nil, let data = data,
                  let decoded = try? JSONDecoder().decode(FeaturedPlaylistsResponse.self, from: data) else {
                return
            }
            let list = decoded.playlists
            if decoded.version == nil && list.isEmpty {
                return
            }
            let outURL = self.featuredCacheURL
            DispatchQueue.global(qos: .utility).async {
                if let encoded = try? JSONEncoder().encode(list) {
                    try? encoded.write(to: outURL, options: .atomic)
                }
            }
            UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "zm_last_featured_sync_at")
            let nextKicker = (decoded.section_kicker ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let nextTitle = (decoded.section_title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !nextKicker.isEmpty {
                UserDefaults.standard.set(nextKicker, forKey: "zm_featured_kicker")
            }
            if !nextTitle.isEmpty {
                UserDefaults.standard.set(nextTitle, forKey: "zm_featured_title")
            }
            DispatchQueue.main.async {
                if !nextKicker.isEmpty { self.featuredSectionKicker = nextKicker }
                if !nextTitle.isEmpty { self.featuredSectionTitle = nextTitle }
                self.featuredPlaylists = list
                // Auto-sync saved personal copies of editorial playlists so server updates arrive silently!
                var changedSaved = false
                for fp in list {
                    if let idx = self.playlists.firstIndex(where: { $0.name.localizedCaseInsensitiveCompare(fp.title) == .orderedSame }) {
                        let resolved = self.songs(for: fp).map { $0.video_id }
                        if !resolved.isEmpty && self.playlists[idx].songIds != resolved {
                            self.playlists[idx].songIds = resolved
                            changedSaved = true
                        }
                    }
                }
                if changedSaved {
                    self.savePlaylists()
                }
                NotificationCenter.default.post(name: .zmFeaturedPlaylistsChanged, object: nil)
            }
        }
    }

    func fetchFeaturedCover(for playlist: FeaturedPlaylist, completion: @escaping (UIImage) -> Void) {
        let fallback = EditorialCovers.cover(for: playlist)
        let raw = (playlist.cover_url ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty, let url = URL(string: raw) else {
            completion(fallback)
            return
        }
        let cacheId = "pl_\(playlist.id)"
        let key = cacheId as NSString
        if let cached = artworkCache.object(forKey: key) {
            completion(cached)
            return
        }
        thumbDiskQueue.async { [weak self] in
            if let diskImg = self?.loadThumbFromDisk(videoId: cacheId) {
                DispatchQueue.main.async { completion(diskImg) }
                return
            }
            guard let self = self else {
                DispatchQueue.main.async { completion(fallback) }
                return
            }
            var req = URLRequest(url: url)
            req.setValue("ZunniMusic-iOS12/0.5.5.3", forHTTPHeaderField: "User-Agent")
            self.session.dataTask(with: req) { [weak self] data, _, _ in
                guard let data = data, let img = UIImage(data: data) else {
                    DispatchQueue.main.async { completion(fallback) }
                    return
                }
                self?.saveThumbToDisk(data, videoId: cacheId)
                self?.artworkCache.setObject(img, forKey: key, cost: data.count)
                DispatchQueue.main.async { completion(img) }
            }.resume()
        }
    }

    func songs(for featured: FeaturedPlaylist) -> [SongSummary] {
        var out: [SongSummary] = []
        var seen = Set<String>()
        for vid in featured.song_ids where !seen.contains(vid) {
            if let s = searchById[vid]?.song ?? library.first(where: { $0.video_id == vid && isAvailable($0.video_id) }) {
                seen.insert(vid)
                out.append(s)
            }
        }
        return out
    }

    func isFeaturedPlaylistSaved(_ featured: FeaturedPlaylist) -> Bool {
        return playlists.contains { $0.name.localizedCaseInsensitiveCompare(featured.title) == .orderedSame }
    }

    @discardableResult
    func toggleSaveFeaturedPlaylist(_ featured: FeaturedPlaylist) -> Bool {
        if let idx = playlists.firstIndex(where: { $0.name.localizedCaseInsensitiveCompare(featured.title) == .orderedSame }) {
            playlists.remove(at: idx)
            savePlaylists()
            return false
        }
        let ids = songs(for: featured).map { $0.video_id }
        let pl = UserPlaylist(
            id: UUID().uuidString,
            name: featured.title,
            songIds: ids,
            createdAt: Date().timeIntervalSince1970
        )
        playlists.insert(pl, at: 0)
        savePlaylists()
        return true
    }

    func cachedSongs() -> [SongSummary] {
        let cache = CacheManager.shared
        return library.filter { cache.isCached(videoId: $0.video_id) || cache.isCached(videoId: "\($0.video_id)__inst") }
    }

    func cachedThumbnail(videoId: String) -> UIImage? {
        return artworkCache.object(forKey: videoId as NSString)
    }

    static func formatTotalDuration(_ songs: [SongSummary]) -> String {
        let totalSec = songs.reduce(0.0) { $0 + ($1.duration ?? 0) }
        let mins = max(1, Int(round(totalSec / 60.0)))
        if mins >= 60 {
            return "\(mins / 60) giờ \(mins % 60) phút"
        }
        return "\(mins) phút"
    }

    // MARK: - Playback & Crossfade

    func preciseCurrentTimeMs() -> Double {
        if let p = player {
            let sec = CMTimeGetSeconds(p.currentTime())
            if sec.isFinite && sec >= 0 {
                return sec * 1000.0 + (currentSong?.offset_ms ?? 0)
            }
        }
        return currentTime * 1000.0 + (currentSong?.offset_ms ?? 0)
    }

    private func invalidatePreloadedNext() {
        nextTask?.cancel()
        nextTask = nil
        preloadInFlightId = nil
        preloadedNext = nil
        lockedUpcomingSong = nil
    }

    private func cancelCrossfade() {
        fadeTimer?.invalidate()
        fadeTimer = nil
        fadePlayer?.pause()
        fadePlayer = nil
        nextTask?.cancel()
        nextTask = nil
        player?.volume = 1.0
    }

    var isCrossfadeSuppressedForAlbum: Bool {
        if case .album = playbackContext {
            return !shuffleEnabled
        }
        return false
    }

    var shouldUseCrossfadeNow: Bool {
        return crossfadeSeconds > 0 && !isCrossfadeSuppressedForAlbum
    }

    func playAlbumTracks(_ songs: [SongSummary], startAt index: Int, albumName: String, shuffled: Bool = false) {
        guard index >= 0 && index < songs.count else { return }
        let ordered = shuffled ? songs.shuffled() : songs
        let startIdx = shuffled ? 0 : index
        clearQueue()
        shuffleEnabled = shuffled
        activeStationName = nil
        NotificationCenter.default.post(name: .zmStationChanged, object: nil)
        if startIdx + 1 < ordered.count {
            for s in ordered[(startIdx + 1)...].prefix(100) {
                addToQueue(s)
            }
        }
        loadAndPlay(videoId: ordered[startIdx].video_id, context: shuffled ? .generic : .album(albumName))
    }

    func loadAndPlay(videoId: String, pushHistory: Bool = true, context: PlaybackContext? = nil) {
        bgCacheWorkItem?.cancel()
        cancelUpcomingPrefetch()
        currentTrackStabilized = false
        sleepFadeTimer?.invalidate()
        sleepFadeTimer = nil
        cancelCrossfade()
        currentTask?.cancel()
        if pushHistory {
            pendingResumeSeek = 0
        }
        if let ctx = context {
            playbackContext = ctx
        } else if !pushHistory {
            // keep existing context when going back
        } else {
            playbackContext = .generic
        }
        isRestoredPlaceholder = false
        let token = UUID()
        detailRequestToken = token
        crossfadeStartedForId = nil
        // Immediately drop previous song's artwork so Hero Zoom never flashes the wrong cover!
        currentArtwork = cachedThumbnail(videoId: videoId)
        NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
        isLoadingTrack = true
        setBuffering(true)
        setStatus("Đang tải bài hát...")
        fetchSongDetail(videoId: videoId, token: token, retriesLeft: 1) { [weak self] result in
            guard let self = self, self.detailRequestToken == token else { return }
            self.isLoadingTrack = false
            switch result {
            case .failure(let err):
                self.setBuffering(false)
                self.setStatus(err.localizedDescription)
            case .success(let (detail, streamURL, isLocalCache)):
                self.activateSong(detail: detail, streamURL: streamURL, isLocalCache: isLocalCache, useFadeIn: false, pushHistory: pushHistory)
            }
        }
    }

    private func cachedStubDetail(videoId: String) -> (SongDetail, URL, Bool)? {
        guard let cachedURL = CacheManager.shared.localFileIfCached(videoId: audioCacheKey(for: videoId)) else { return nil }
        let summary = library.first(where: { $0.video_id == videoId })
        let stub = SongDetail(
            video_id: videoId,
            title: summary?.title,
            artist: summary?.artist,
            album: summary?.album,
            duration: summary?.duration,
            offset_ms: 0,
            thumbnail: nil,
            music_url: nil,
            music_mp3_url: nil,
            original_url: nil,
            ttml: nil,
            lrc: nil,
            category: summary?.category
        )
        return (stub, cachedURL, true)
    }

    private func cacheSongDetail(_ detail: SongDetail) {
        prefetchedDetails[detail.video_id] = (detail: detail, fetchedAt: Date())
        prefetchOrder.removeAll { $0 == detail.video_id }
        prefetchOrder.append(detail.video_id)
        while prefetchOrder.count > 8 {
            let old = prefetchOrder.removeFirst()
            prefetchedDetails.removeValue(forKey: old)
        }
    }

    private func freshCachedDetail(for videoId: String) -> SongDetail? {
        guard let entry = prefetchedDetails[videoId] else { return nil }
        if Date().timeIntervalSince(entry.fetchedAt) < signedDetailReuseTTL {
            return entry.detail
        }
        prefetchedDetails.removeValue(forKey: videoId)
        prefetchOrder.removeAll { $0 == videoId }
        return nil
    }

    private func resolveDetailOutcome(_ detail: SongDetail) -> Result<(SongDetail, URL, Bool), NSError> {
        if let cachedURL = CacheManager.shared.localFileIfCached(videoId: audioCacheKey(for: detail.video_id)) {
            return .success((detail, cachedURL, true))
        }
        guard let streamStr = detail.playableURLString(preferredFormat: availableFormats[detail.video_id], instrumental: instrumentalMode),
              let streamURL = URL(string: streamStr) else {
            return .failure(NSError(domain: "ZunniMusic", code: 4, userInfo: [NSLocalizedDescriptionKey: instrumentalMode ? "Bài này chưa có bản Instrumental trên kho nhạc." : "Bài này chưa có bản gốc trên kho nhạc."]))
        }
        return .success((detail, streamURL, false))
    }

    private func fetchSongDetail(
        videoId: String,
        token: UUID? = nil,
        retriesLeft: Int = 1,
        completion: @escaping (Result<(SongDetail, URL, Bool), NSError>) -> Void
    ) {
        if let fresh = freshCachedDetail(for: videoId) {
            let outcome = resolveDetailOutcome(fresh)
            if case .success = outcome {
                DispatchQueue.main.async {
                    if let tok = token, self.detailRequestToken != tok { return }
                    completion(outcome)
                }
                return
            }
        }
        guard let encoded = videoId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: baseURL + "/api/songs/" + encoded) else {
            completion(.failure(NSError(domain: "ZunniMusic", code: 1, userInfo: [NSLocalizedDescriptionKey: "Mã bài hát không hợp lệ."])))
            return
        }
        var req = URLRequest(url: url)
        req.setValue("ZunniMusic-iOS12/0.5.2", forHTTPHeaderField: "User-Agent")
        let task = session.dataTask(with: req) { [weak self] data, resp, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let tok = token, self.detailRequestToken != tok { return }
                if let err = err {
                    if (err as NSError).code == NSURLErrorCancelled { return }
                    if retriesLeft > 0 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                            guard let self = self else { return }
                            if let tok = token, self.detailRequestToken != tok { return }
                            self.fetchSongDetail(videoId: videoId, token: token, retriesLeft: retriesLeft - 1, completion: completion)
                        }
                        return
                    }
                    // Offline fallback: if MP3 is cached on disk, play it immediately!
                    if let cached = self.cachedStubDetail(videoId: videoId) {
                        completion(.success(cached))
                        return
                    }
                    completion(.failure(NSError(domain: "ZunniMusic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Lỗi mạng: \(err.localizedDescription)"])))
                    return
                }
                if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                    if (http.statusCode >= 500 || http.statusCode == 429), retriesLeft > 0 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                            guard let self = self else { return }
                            if let tok = token, self.detailRequestToken != tok { return }
                            self.fetchSongDetail(videoId: videoId, token: token, retriesLeft: retriesLeft - 1, completion: completion)
                        }
                        return
                    }
                    if let cached = self.cachedStubDetail(videoId: videoId) {
                        completion(.success(cached))
                        return
                    }
                    completion(.failure(NSError(domain: "ZunniMusic", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "Server lỗi HTTP \(http.statusCode)"])))
                    return
                }
                guard let data = data,
                      let detail = try? JSONDecoder().decode(SongDetail.self, from: data) else {
                    if let cached = self.cachedStubDetail(videoId: videoId) {
                        completion(.success(cached))
                        return
                    }
                    completion(.failure(NSError(domain: "ZunniMusic", code: 3, userInfo: [NSLocalizedDescriptionKey: "Không đọc được thông tin bài hát."])))
                    return
                }
                if !self.serverConnected {
                    self.serverConnected = true
                    self.serverStatusText = "Đã kết nối"
                    NotificationCenter.default.post(name: .zmServerStatusChanged, object: nil)
                }
                self.cacheSongDetail(detail)
                completion(self.resolveDetailOutcome(detail))
            }
        }
        if token != nil {
            currentTask = task
        }
        task.resume()
    }

    private func activateSong(detail: SongDetail, streamURL: URL, isLocalCache: Bool, useFadeIn: Bool, pushHistory: Bool) {
        recordTasteSkipIfQuick()
        currentSongPlayedSec = 0
        currentSongCompletedRecorded = false
        if pushHistory, currentSong?.video_id != detail.video_id {
            historyIds.append(detail.video_id)
            if historyIds.count > 40 { historyIds.removeFirst() }
        }
        recentIds.removeAll { $0 == detail.video_id }
        recentIds.insert(detail.video_id, at: 0)
        if recentIds.count > 40 { recentIds = Array(recentIds.prefix(40)) }
        UserDefaults.standard.set(recentIds, forKey: "zm_recent_ids")
        sessionPlayedIds.removeAll { $0 == detail.video_id }
        sessionPlayedIds.insert(detail.video_id, at: 0)
        if sessionPlayedIds.count > 80 { sessionPlayedIds = Array(sessionPlayedIds.prefix(80)) }
        if let summary = searchById[detail.video_id]?.song ?? library.first(where: { $0.video_id == detail.video_id }) {
            let aKey = searchById[detail.video_id]?.primaryArtistKey ?? summary.primaryArtistKey
            if !aKey.isEmpty {
                recentArtistKeys.removeAll { $0 == aKey }
                recentArtistKeys.insert(aKey, at: 0)
                if recentArtistKeys.count > 6 { recentArtistKeys = Array(recentArtistKeys.prefix(6)) }
            }
            taste.totalPlays += 1
            applyTasteDelta(for: summary, weight: 1.0)
            persistTaste()
        }
        invalidatePreloadedNext()

        currentSong = detail
        cacheSongDetail(detail)
        isRestoredPlaceholder = false
        currentTrackStabilized = false
        currentArtwork = cachedThumbnail(videoId: detail.video_id)
        lyrics = LyricsParser.parse(ttml: detail.ttml, lrc: detail.lrc)
        activeLyricIndex = -1
        currentTime = pendingResumeSeek
        duration = detail.duration ?? 0
        crossfadeStartedForId = nil
        setStatus(isLocalCache ? (instrumentalMode ? "Đang phát Instrumental (offline)" : "Đang phát từ bộ nhớ máy (0 KB 4G)") : (instrumentalMode ? "Đang phát bản Instrumental (Beat)" : ""))
        persistLastPlayedMeta(song: detail)

        if !isLocalCache {
            scheduleDeferredBackgroundCache(cacheKey: audioCacheKey(for: detail.video_id), remoteURL: streamURL, delaySec: 3.5)
        }

        if useFadeIn {
            startCrossfadeHandoff(to: streamURL)
        } else {
            setupMainPlayer(with: streamURL)
            if pendingResumeSeek > 2 {
                let targetSeek = pendingResumeSeek
                pendingResumeSeek = 0
                seek(to: targetSeek)
            } else {
                pendingResumeSeek = 0
            }
        }
        loadArtwork(for: detail)
        NotificationCenter.default.post(name: .zmSongChanged, object: nil)
        NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
        pushNowPlayingInfo()
    }

    private func detachPlayerObservers() {
        itemStatusObs?.invalidate()
        itemStatusObs = nil
        timeControlObs?.invalidate()
        timeControlObs = nil
        setBuffering(false)
        if let obs = timeObserver {
            player?.removeTimeObserver(obs)
            timeObserver = nil
        }
        if let endObs = endObserver {
            NotificationCenter.default.removeObserver(endObs)
            endObserver = nil
        }
        if let failObs = failObserver {
            NotificationCenter.default.removeObserver(failObs)
            failObserver = nil
        }
    }

    private func setBuffering(_ buffering: Bool) {
        let effective = buffering || isLoadingTrack
        if isBuffering != effective {
            isBuffering = effective
            NotificationCenter.default.post(name: .zmBufferingChanged, object: nil)
        }
    }

    private func attachObservers(to target: AVPlayer, item: AVPlayerItem) {
        timeControlObs = target.observe(\.timeControlStatus, options: [.new]) { [weak self] pl, _ in
            DispatchQueue.main.async {
                self?.setBuffering(pl.timeControlStatus == .waitingToPlayAtSpecifiedRate)
            }
        }

        itemStatusObs = item.observe(\.status, options: [.new]) { [weak self] itm, _ in
            if itm.status == .failed {
                DispatchQueue.main.async {
                    self?.setStatus("Không phát được nhạc: \(itm.error?.localizedDescription ?? "lỗi stream")")
                }
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            self?.handleSongEnded()
        }

        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
            self?.setStatus("Stream bị gián đoạn: \(err?.localizedDescription ?? "thử lại")")
        }

        let interval = CMTime(seconds: 0.20, preferredTimescale: 600)
        timeObserver = target.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            guard let self = self else { return }
            let sec = CMTimeGetSeconds(time)
            if sec.isFinite && sec >= 0 {
                self.currentTime = sec
                self.currentSongPlayedSec = sec
            }
            if let itemDur = target.currentItem?.duration {
                let d = CMTimeGetSeconds(itemDur)
                if d.isFinite && d > 0 {
                    self.duration = d
                    if !self.currentSongCompletedRecorded && self.currentTime >= d * 0.60,
                       let vid = self.currentSong?.video_id,
                       let s = self.library.first(where: { $0.video_id == vid }) {
                        self.currentSongCompletedRecorded = true
                        self.applyTasteDelta(for: s, weight: 1.5)
                        self.persistTaste()
                    }
                }
            }
            self.updateActiveLyric()
            if !self.currentTrackStabilized, self.isPlaying, !self.isBuffering, let cur = self.currentSong, !cur.video_id.hasPrefix("local:") {
                let isLocalCurrent = CacheManager.shared.isCached(videoId: self.audioCacheKey(for: cur.video_id))
                let threshold: Double = isLocalCurrent ? 1.5 : 4.0
                if self.currentTime >= threshold {
                    self.currentTrackStabilized = true
                    self.startPostStabilizePrefetch()
                }
            }
            self.maybePreloadNextSong()
            self.maybeStartAutoCrossfade()
            if self.sleepEndOfSong, self.sleepFadeTimer == nil, self.duration > 15.0 {
                let rem = self.duration - self.currentTime
                if rem <= 10.0 && rem > 0.5 {
                    self.beginSleepFadeOut(duration: rem)
                }
            }
            if Date().timeIntervalSince(self.lastSavedPosAt) > 5.0 {
                self.lastSavedPosAt = Date()
                self.saveLastPlayedPositionNow()
            }
            NotificationCenter.default.post(name: .zmProgressUpdated, object: nil)
        }
    }

    private func setupMainPlayer(with url: URL) {
        detachPlayerObservers()
        let item = AVPlayerItem(url: url)
        configurePlayerItem(item)
        if let existing = player {
            existing.volume = 1.0
            existing.replaceCurrentItem(with: item)
        } else {
            player = AVPlayer(playerItem: item)
        }
        configureAudioSession()
        player?.play()
        isPlaying = true
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        if let p = player {
            attachObservers(to: p, item: item)
        }
    }

    private func startCrossfadeHandoff(to nextURL: URL, prewarmedItem: AVPlayerItem? = nil) {
        let fadeDur = max(1.0, Double(crossfadeSeconds))
        let oldPlayer = player
        detachPlayerObservers()

        let nextItem = prewarmedItem ?? AVPlayerItem(url: nextURL)
        configurePlayerItem(nextItem)
        let incoming = AVPlayer(playerItem: nextItem)
        incoming.volume = 0.0
        configureAudioSession()
        incoming.play()

        player = incoming
        fadePlayer = oldPlayer
        isPlaying = true
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        attachObservers(to: incoming, item: nextItem)

        let start = Date()
        fadeTimer?.invalidate()
        fadeTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] timer in
            guard let self = self else {
                timer.invalidate()
                return
            }
            let p = min(1.0, max(0.0, Date().timeIntervalSince(start) / fadeDur))
            incoming.volume = Float(sin(p * .pi * 0.5))
            oldPlayer?.volume = Float(cos(p * .pi * 0.5))
            if p >= 1.0 {
                timer.invalidate()
                self.fadeTimer = nil
                oldPlayer?.pause()
                self.fadePlayer = nil
                incoming.volume = 1.0
            }
        }
    }

    private func resolveUpcomingSongs(limit: Int = 3) -> [SongSummary] {
        let curId = currentSong?.video_id
        var out: [SongSummary] = []
        var seen = Set<String>()
        if let cid = curId { seen.insert(cid) }

        for s in queue {
            if !seen.contains(s.video_id) {
                seen.insert(s.video_id)
                out.append(s)
                if out.count >= limit { return out }
            }
        }
        if autoplayEnabled || repeatMode == .all || shuffleEnabled {
            if let locked = lockedUpcomingSong, !seen.contains(locked.video_id) {
                seen.insert(locked.video_id)
                out.append(locked)
                if out.count >= limit { return out }
            }
            let seed: SongSummary? = currentSong.map { cur in
                searchById[cur.video_id]?.song ?? SongSummary(
                    video_id: cur.video_id,
                    title: cur.title,
                    artist: cur.artist,
                    album: cur.album,
                    duration: cur.duration,
                    category: cur.category,
                    updated_at: nil
                )
            }
            let moodForNext: MoodPreset = activeStationName != nil ? currentMood : .auto
            let recs = recommendedSongs(limit: max(8, limit * 2), forMood: moodForNext, useGlobalTaste: seed == nil, seedSong: seed)
            for s in recs {
                if !seen.contains(s.video_id) {
                    seen.insert(s.video_id)
                    out.append(s)
                    if out.count >= limit { break }
                }
            }
        }
        return out
    }

    private func cancelUpcomingPrefetch() {
        prefetchRescheduleWork?.cancel()
        prefetchRescheduleWork = nil
        prefetchGeneration += 1
    }

    private func rescheduleUpcomingPrefetchIfStable() {
        guard currentTrackStabilized, isPlaying, !isBuffering else { return }
        prefetchRescheduleWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.startPostStabilizePrefetch()
        }
        prefetchRescheduleWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: work)
    }

    /// Runs strictly sequentially after the current stream stabilizes:
    /// 1) Current track's companion audio (Instrumental <-> Original) for instant mode toggling.
    /// 2) Up to 3 upcoming songs from Queue / Next up (detail + current mode + companion Instrumental + thumb).
    private func startPostStabilizePrefetch() {
        guard CacheManager.shared.maxCacheMB > 0,
              isPlaying,
              !isBuffering,
              let cur = currentSong,
              !cur.video_id.hasPrefix("local:") else { return }

        prefetchGeneration += 1
        let gen = prefetchGeneration
        let primaryIsInst = instrumentalMode
        let companionIsInst = !primaryIsInst

        func isStillValid() -> Bool {
            return self.prefetchGeneration == gen && self.isPlaying && !self.isBuffering && CacheManager.shared.maxCacheMB > 0
        }

        func cacheMode(detail: SongDetail, instrumental: Bool, done: @escaping () -> Void) {
            guard isStillValid() else { return }
            let key = audioCacheKey(for: detail.video_id, instrumental: instrumental)
            if CacheManager.shared.isCached(videoId: key) {
                done()
                return
            }
            guard let urlStr = detail.playableURLString(preferredFormat: availableFormats[detail.video_id], instrumental: instrumental),
                  let remoteURL = URL(string: urlStr) else {
                done()
                return
            }
            CacheManager.shared.downloadNow(videoId: key, remoteURL: remoteURL, bypassLimit: false) { _ in
                DispatchQueue.main.async { done() }
            }
        }

        let upcoming = resolveUpcomingSongs(limit: maxPrefetchUpcoming)
        var idx = 0

        func prefetchNextUpcoming() {
            guard isStillValid(), idx < upcoming.count else { return }
            let song = upcoming[idx]
            idx += 1
            fetchThumbnail(videoId: song.video_id) { _ in }
            fetchSongDetail(videoId: song.video_id) { [weak self] result in
                guard self != nil, isStillValid() else { return }
                guard case .success(let (detail, _, _)) = result else {
                    prefetchNextUpcoming()
                    return
                }
                cacheMode(detail: detail, instrumental: primaryIsInst) {
                    cacheMode(detail: detail, instrumental: companionIsInst) {
                        prefetchNextUpcoming()
                    }
                }
            }
        }

        // First warm companion mode of the CURRENT song so switching Original <-> Instrumental is instant!
        cacheMode(detail: cur, instrumental: companionIsInst) {
            prefetchNextUpcoming()
        }
    }

    private func resolveUpcomingSong() -> SongSummary? {
        if let qFirst = queue.first {
            lockedUpcomingSong = qFirst
            return qFirst
        }
        if let locked = lockedUpcomingSong, locked.video_id != currentSong?.video_id {
            return locked
        }
        let next = pickNextSong()
        lockedUpcomingSong = next
        return next
    }

    /// Pre-fetches next track detail, warms AVURLAsset, and starts background cache ~28s before track end
    /// so crossfade starts with ZERO buffering gap!
    private func maybePreloadNextSong() {
        guard isPlaying,
              !sleepEndOfSong,
              repeatMode != .one,
              (autoplayEnabled || repeatMode == .all || shuffleEnabled),
              duration > 18.0,
              let curId = currentSong?.video_id else { return }

        let remaining = duration - currentTime
        guard remaining <= 28.0 && remaining > 1.0 else { return }
        guard let next = resolveUpcomingSong(), next.video_id != curId else { return }
        if preloadedNext?.videoId == next.video_id || preloadInFlightId == next.video_id { return }

        preloadInFlightId = next.video_id
        fetchSongDetail(videoId: next.video_id) { [weak self] result in
            guard let self = self, self.preloadInFlightId == next.video_id else { return }
            self.preloadInFlightId = nil
            guard self.currentSong?.video_id == curId else { return }
            if case .success(let (detail, streamURL, isLocal)) = result {
                if !isLocal {
                    CacheManager.shared.cacheInBackground(videoId: self.audioCacheKey(for: detail.video_id), remoteURL: streamURL)
                }
                let asset = AVURLAsset(url: streamURL)
                asset.loadValuesAsynchronously(forKeys: ["playable", "duration"]) {
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.currentSong?.video_id == curId else { return }
                        let item = AVPlayerItem(asset: asset)
                        self.preloadedNext = (videoId: detail.video_id, detail: detail, streamURL: streamURL, isLocal: isLocal, item: item)
                    }
                }
            }
        }
    }

    private func maybeStartAutoCrossfade() {
        guard shouldUseCrossfadeNow,
              isPlaying,
              !sleepEndOfSong,
              repeatMode != .one,
              (autoplayEnabled || repeatMode == .all || shuffleEnabled),
              duration > Double(crossfadeSeconds) + 6.0,
              let curId = currentSong?.video_id,
              crossfadeStartedForId != curId else { return }

        let remaining = duration - currentTime
        guard remaining <= Double(crossfadeSeconds) && remaining > 0.4 else { return }

        // Instant zero-latency handoff if already preloaded!
        if let pre = preloadedNext, pre.videoId != curId {
            crossfadeStartedForId = curId
            let fromQueue = (queue.first?.video_id == pre.videoId)
            preloadedNext = nil
            lockedUpcomingSong = nil
            if fromQueue {
                queue.removeFirst()
                NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
            }
            activatePreloadedSong(detail: pre.detail, streamURL: pre.streamURL, isLocalCache: pre.isLocal, item: pre.item)
            return
        }

        // Fallback if track was skipped close to the end before preload completed
        guard let next = resolveUpcomingSong(), next.video_id != curId else { return }
        let fromQueue = (queue.first?.video_id == next.video_id)
        crossfadeStartedForId = curId
        fetchSongDetail(videoId: next.video_id) { [weak self] result in
            guard let self = self, self.currentSong?.video_id == curId, self.isPlaying else { return }
            if case .success(let (detail, streamURL, isLocal)) = result {
                if fromQueue, self.queue.first?.video_id == next.video_id {
                    self.queue.removeFirst()
                    NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
                }
                self.activateSong(detail: detail, streamURL: streamURL, isLocalCache: isLocal, useFadeIn: true, pushHistory: true)
            }
        }
    }

    private func activatePreloadedSong(detail: SongDetail, streamURL: URL, isLocalCache: Bool, item: AVPlayerItem) {
        recordTasteSkipIfQuick()
        currentSongPlayedSec = 0
        currentSongCompletedRecorded = false
        if currentSong?.video_id != detail.video_id {
            historyIds.append(detail.video_id)
            if historyIds.count > 40 { historyIds.removeFirst() }
        }
        recentIds.removeAll { $0 == detail.video_id }
        recentIds.insert(detail.video_id, at: 0)
        if recentIds.count > 40 { recentIds = Array(recentIds.prefix(40)) }
        UserDefaults.standard.set(recentIds, forKey: "zm_recent_ids")
        sessionPlayedIds.removeAll { $0 == detail.video_id }
        sessionPlayedIds.insert(detail.video_id, at: 0)
        if sessionPlayedIds.count > 80 { sessionPlayedIds = Array(sessionPlayedIds.prefix(80)) }
        if let summary = searchById[detail.video_id]?.song ?? library.first(where: { $0.video_id == detail.video_id }) {
            let aKey = searchById[detail.video_id]?.primaryArtistKey ?? summary.primaryArtistKey
            if !aKey.isEmpty {
                recentArtistKeys.removeAll { $0 == aKey }
                recentArtistKeys.insert(aKey, at: 0)
                if recentArtistKeys.count > 6 { recentArtistKeys = Array(recentArtistKeys.prefix(6)) }
            }
            taste.totalPlays += 1
            applyTasteDelta(for: summary, weight: 1.0)
            persistTaste()
        }
        invalidatePreloadedNext()
        currentSong = detail
        cacheSongDetail(detail)
        isRestoredPlaceholder = false
        currentTrackStabilized = false
        currentArtwork = cachedThumbnail(videoId: detail.video_id)
        lyrics = LyricsParser.parse(ttml: detail.ttml, lrc: detail.lrc)
        activeLyricIndex = -1
        currentTime = 0
        duration = detail.duration ?? 0
        crossfadeStartedForId = nil
        setStatus(isLocalCache ? (instrumentalMode ? "Đang phát Instrumental (offline)" : "Đang phát từ bộ nhớ máy (0 KB 4G)") : (instrumentalMode ? "Đang phát bản Instrumental (Beat)" : ""))
        persistLastPlayedMeta(song: detail)
        startCrossfadeHandoff(to: streamURL, prewarmedItem: item)
        loadArtwork(for: detail)
        NotificationCenter.default.post(name: .zmSongChanged, object: nil)
        NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
        pushNowPlayingInfo()
    }

    private func saveThumbToDisk(_ data: Data, videoId: String) {
        let url = thumbFileURL(videoId)
        thumbDiskQueue.async {
            try? data.write(to: url, options: .atomic)
        }
    }

    private func loadThumbFromDisk(videoId: String) -> UIImage? {
        let url = thumbFileURL(videoId)
        guard let data = try? Data(contentsOf: url), let img = UIImage(data: data) else { return nil }
        artworkCache.setObject(img, forKey: videoId as NSString, cost: data.count)
        return img
    }

    private func loadArtwork(for song: SongDetail) {
        artworkTask?.cancel()
        let key = song.video_id as NSString
        if let cached = artworkCache.object(forKey: key) ?? loadThumbFromDisk(videoId: song.video_id) {
            currentArtwork = cached
            NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
            pushNowPlayingInfo()
            return
        }
        let raw = song.thumbnail ?? (baseURL + "/api/thumb/" + song.video_id)
        guard let url = URL(string: raw) else { return }
        var req = URLRequest(url: url)
        req.setValue("ZunniMusic-iOS12/0.5.2", forHTTPHeaderField: "User-Agent")
        artworkTask = session.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self, let data = data, let img = UIImage(data: data) else { return }
            self.saveThumbToDisk(data, videoId: song.video_id)
            DispatchQueue.main.async {
                guard self.currentSong?.video_id == song.video_id else { return }
                self.artworkCache.setObject(img, forKey: key, cost: data.count)
                self.currentArtwork = img
                NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
                self.pushNowPlayingInfo()
            }
        }
        artworkTask?.resume()
    }

    private func updateActiveLyric() {
        guard !lyrics.isEmpty else { return }
        let curMs = preciseCurrentTimeMs()
        var found = -1
        for (idx, line) in lyrics.enumerated() {
            if line.startMs <= curMs + 140 {
                found = idx
            } else {
                break
            }
        }
        if found != activeLyricIndex {
            activeLyricIndex = found
            NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
            if lockLyricsEnabled {
                pushNowPlayingInfo()
            }
        }
    }

    func togglePlayPause() {
        if currentSong == nil {
            if let pick = pickNextSong() {
                loadAndPlay(videoId: pick.video_id)
            }
            return
        }
        if isPlaying { pause() } else { resume() }
    }

    func resume() {
        sleepFadeTimer?.invalidate()
        sleepFadeTimer = nil
        player?.volume = 1.0
        if isRestoredPlaceholder, let song = currentSong, !song.video_id.hasPrefix("local:") {
            isRestoredPlaceholder = false
            pendingResumeSeek = currentTime
            loadAndPlay(videoId: song.video_id, pushHistory: false)
            return
        }
        configureAudioSession()
        player?.play()
        isPlaying = true
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        pushNowPlayingInfo()
    }

    func pause() {
        bgCacheWorkItem?.cancel()
        cancelUpcomingPrefetch()
        cancelCrossfade()
        player?.pause()
        isPlaying = false
        saveLastPlayedPositionNow()
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        pushNowPlayingInfo()
    }

    func seek(to seconds: Double) {
        let clamped = max(0, duration > 0 ? min(duration, seconds) : seconds)
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        player?.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            guard let self = self else { return }
            self.currentTime = clamped
            self.updateActiveLyric()
            self.pushNowPlayingInfo()
            NotificationCenter.default.post(name: .zmProgressUpdated, object: nil)
        }
    }

    func playPrevious() {
        if currentTime > 3.0 {
            seek(to: 0)
            return
        }
        if historyIds.count >= 2 {
            historyIds.removeLast()
            let prevId = historyIds[historyIds.count - 1]
            loadAndPlay(videoId: prevId, pushHistory: false)
        } else {
            seek(to: 0)
        }
    }

    func playNext() {
        if !queue.isEmpty {
            let next = queue.removeFirst()
            NotificationCenter.default.post(name: .zmQueueChanged, object: nil)
            // Keep album context only if the queued track belongs to the currently playing album.
            let nextCtx: PlaybackContext
            if case .album(let albName) = playbackContext,
               TextNorm.normalize(next.displayAlbum) == TextNorm.normalize(albName) {
                nextCtx = .album(albName)
            } else {
                nextCtx = .generic
            }
            loadAndPlay(videoId: next.video_id, context: nextCtx)
            return
        }
        // Album queue finished -> switch smoothly back to Autoplay Radio (crossfade re-enabled!)
        guard let next = pickNextSong() else {
            setStatus("Không còn bài hát phù hợp.")
            return
        }
        loadAndPlay(videoId: next.video_id, context: .radio)
    }

    private func handleSongEnded() {
        if sleepEndOfSong {
            sleepEndOfSong = false
            pause()
            setStatus("Đã tạm dừng khi hết bài.")
            return
        }
        if repeatMode == .one {
            seek(to: 0)
            resume()
            return
        }
        if autoplayEnabled || repeatMode == .all || shuffleEnabled {
            playNext()
        } else {
            isPlaying = false
            NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
            pushNowPlayingInfo()
        }
    }

    func fetchThumbnail(videoId: String, completion: @escaping (UIImage?) -> Void) {
        let key = videoId as NSString
        if let cached = artworkCache.object(forKey: key) {
            completion(cached)
            return
        }
        thumbDiskQueue.async { [weak self] in
            if let diskImg = self?.loadThumbFromDisk(videoId: videoId) {
                DispatchQueue.main.async { completion(diskImg) }
                return
            }
            guard let self = self, let url = URL(string: self.baseURL + "/api/thumb/" + videoId) else {
                DispatchQueue.main.async { completion(nil) }
                return
            }
            var req = URLRequest(url: url)
            req.setValue("ZunniMusic-iOS12/0.5.2", forHTTPHeaderField: "User-Agent")
            self.session.dataTask(with: req) { [weak self] data, _, _ in
                guard let data = data, let img = UIImage(data: data) else {
                    DispatchQueue.main.async { completion(nil) }
                    return
                }
                self?.saveThumbToDisk(data, videoId: videoId)
                self?.artworkCache.setObject(img, forKey: key, cost: data.count)
                DispatchQueue.main.async { completion(img) }
            }.resume()
        }
    }

    private func artistAvatarDiskKey(for artistName: String) -> String {
        let norm = TextNorm.normalize(artistName).replacingOccurrences(of: " ", with: "_")
        let safe = String(norm.unicodeScalars.filter {
            ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57) || $0.value == 95
        }.prefix(58))
        return "art_" + safe
    }

    func cachedArtistAvatar(artistName: String) -> UIImage? {
        let key = artistAvatarDiskKey(for: artistName)
        guard key.count > 4 else { return nil }
        return artworkCache.object(forKey: key as NSString)
    }

    /// Fetch official high-res artist portrait from Deezer's public studio artist catalog
    /// (same official label portraits as Spotify, zero API key/login needed) with strict
    /// accent-insensitive name matching, RAM + disk cache, in-flight dedup, and fallback.
    func fetchArtistAvatar(artistName: String, fallbackVideoId: String, completion: @escaping (UIImage?) -> Void) {
        let normTarget = TextNorm.normalize(artistName)
        let diskKey = artistAvatarDiskKey(for: artistName)
        guard !normTarget.isEmpty, diskKey.count > 4 else {
            fetchThumbnail(videoId: fallbackVideoId, completion: completion)
            return
        }
        if let cached = artworkCache.object(forKey: diskKey as NSString) {
            completion(cached)
            return
        }
        artistAvatarLock.lock()
        let isKnownMiss = artistAvatarMisses.contains(diskKey)
        artistAvatarLock.unlock()
        if isKnownMiss {
            fetchThumbnail(videoId: fallbackVideoId, completion: completion)
            return
        }

        thumbDiskQueue.async { [weak self] in
            guard let self = self else { return }
            if let diskImg = self.loadThumbFromDisk(videoId: diskKey) {
                self.artworkCache.setObject(diskImg, forKey: diskKey as NSString)
                DispatchQueue.main.async { completion(diskImg) }
                return
            }

            self.artistAvatarLock.lock()
            if self.artistAvatarInflight[diskKey] != nil {
                self.artistAvatarInflight[diskKey]?.append(completion)
                self.artistAvatarLock.unlock()
                return
            }
            self.artistAvatarInflight[diskKey] = [completion]
            self.artistAvatarLock.unlock()

            let finish: (UIImage?) -> Void = { [weak self] img in
                guard let self = self else { return }
                self.artistAvatarLock.lock()
                let callbacks = self.artistAvatarInflight.removeValue(forKey: diskKey) ?? []
                self.artistAvatarLock.unlock()
                DispatchQueue.main.async {
                    for cb in callbacks { cb(img) }
                }
            }

            let failToFallback: () -> Void = { [weak self] in
                guard let self = self else { finish(nil); return }
                self.artistAvatarLock.lock()
                self.artistAvatarMisses.insert(diskKey)
                self.artistAvatarLock.unlock()
                self.fetchThumbnail(videoId: fallbackVideoId) { img in finish(img) }
            }

            var comps = URLComponents(string: "https://api.deezer.com/search/artist")
            comps?.queryItems = [
                URLQueryItem(name: "q", value: artistName),
                URLQueryItem(name: "limit", value: "8")
            ]
            guard let url = comps?.url else {
                failToFallback()
                return
            }
            var req = URLRequest(url: url)
            req.timeoutInterval = 8
            req.setValue("ZunniMusic-iOS12/0.5.5", forHTTPHeaderField: "User-Agent")

            self.session.dataTask(with: req) { [weak self] data, _, _ in
                guard let self = self,
                      let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let list = json["data"] as? [[String: Any]] else {
                    failToFallback()
                    return
                }
                let matched = list.first { item in
                    guard let candidate = item["name"] as? String else { return false }
                    return TextNorm.normalize(candidate) == normTarget
                }
                let rawPic = (matched?["picture_big"] as? String) ?? (matched?["picture_medium"] as? String) ?? ""
                guard !rawPic.isEmpty,
                      !rawPic.contains("d41d8cd98f00b204e9800998ecf8427e"),
                      !rawPic.contains("/artist//"),
                      let picURL = URL(string: rawPic) else {
                    failToFallback()
                    return
                }
                var imgReq = URLRequest(url: picURL)
                imgReq.timeoutInterval = 10
                self.session.dataTask(with: imgReq) { [weak self] imgData, _, _ in
                    guard let self = self,
                          let imgData = imgData,
                          let img = UIImage(data: imgData) else {
                        failToFallback()
                        return
                    }
                    self.saveThumbToDisk(imgData, videoId: diskKey)
                    self.artworkCache.setObject(img, forKey: diskKey as NSString, cost: imgData.count)
                    finish(img)
                }.resume()
            }.resume()
        }
    }

    /// YouTube Music / Spotify-inspired on-device recommendation engine (zero regexes on main thread!):
    /// - Uses precomputed `searchIndex` (O(N) plain string checks, < 2ms on iPhone 6 A8).
    /// - Hard recency cooldown prevents looping recently played tracks (e.g. SOOBIN spinning forever).
    /// - When `seedSong` is provided (Autoplay / Up Next Radio), strictly prioritizes matching
    ///   language & vibe (so K-Pop upbeat like TWICE never jumps to sad V-Pop ballad!).
    func recommendedSongs(
        limit: Int = 12,
        forMood moodOverride: MoodPreset? = nil,
        useGlobalTaste: Bool = true,
        seedSong: SongSummary? = nil
    ) -> [SongSummary] {
        let indexPool = searchIndex.filter { !taste.dislikedIds.contains($0.song.video_id) }
        guard !indexPool.isEmpty else {
            return playableSongs().filter { !taste.dislikedIds.contains($0.video_id) }.prefix(limit).map { $0 }
        }

        let mood = moodOverride ?? currentMood
        let curId = seedSong?.video_id ?? currentSong?.video_id
        let isSeedRadio = (seedSong != nil)

        // Strong hard cooldown so played songs don't loop back quickly!
        let cooldownLimit = isSeedRadio
            ? min(60, max(8, indexPool.count / 2))
            : min(12, max(4, indexPool.count / 4))
        var cooldownSet = Set(sessionPlayedIds.prefix(cooldownLimit))
        for rid in recentIds.prefix(isSeedRadio ? 35 : 8) { cooldownSet.insert(rid) }
        if let cid = curId { cooldownSet.insert(cid) }

        let freshCandidates = indexPool.filter { !cooldownSet.contains($0.song.video_id) }
        let pool = freshCandidates.count >= max(limit, 8)
            ? freshCandidates
            : indexPool.filter { $0.song.video_id != curId }

        let seedEntry: SearchEntry? = seedSong.flatMap { searchById[$0.video_id] }
        let seedLang = seedEntry?.langCode ?? seedSong?.langCode
        let seedVibe = seedEntry?.vibe
        let seedGenre = seedEntry?.normGenre ?? ""
        let seedAlbum = seedEntry?.normAlbum ?? ""
        let seedYear = seedEntry?.song.year ?? seedSong?.year ?? 0
        // Blend last 3 session tracks for smooth Spotify-style session drift!
        let driftEntries: [(SearchEntry, Double)] = sessionPlayedIds.prefix(3).enumerated().compactMap { idx, vid in
            guard let e = searchById[vid] else { return nil }
            let w = idx == 0 ? 1.0 : (idx == 1 ? 0.5 : 0.25)
            return (e, w)
        }
        let recentArtSet = Set(recentArtistKeys.prefix(3))
        let cache = CacheManager.shared

        let scored = pool.map { e -> (SearchEntry, Double) in
            let s = e.song
            var score = Double.random(in: 0...2.0)

            if isSeedRadio, let sLang = seedLang {
                // YouTube Music / Spotify Radio: stay in the same language, era, genre & energy world!
                let seedIsVi = (sLang == "vi")
                let candIsVi = (e.langCode == "vi")
                if e.langCode == sLang {
                    score += 8.5
                } else if !seedIsVi && !candIsVi {
                    score += 3.2 // kr/jp/en/cn blend softly
                } else {
                    score -= 7.8 // strongly prevent TWICE <-> sad V-Pop whiplash!
                }

                // Vibe coherence (upbeat <-> upbeat, sad <-> sad/night, never clash upbeat <-> sad)
                if let sv = seedVibe, sv != "neutral" {
                    if e.vibe == sv {
                        score += 4.5
                    } else if (sv == "sad" && e.vibe == "night") || (sv == "night" && e.vibe == "sad") {
                        score += 2.2
                    } else if (sv == "upbeat" && e.vibe == "sad") || (sv == "sad" && e.vibe == "upbeat") {
                        score -= 5.8
                    }
                }

                // Session drift across last 3 tracks (genre & era proximity)
                for (de, w) in driftEntries {
                    if !de.normGenre.isEmpty && !e.normGenre.isEmpty && (e.normGenre == de.normGenre || e.normGenre.contains(de.normGenre) || de.normGenre.contains(e.normGenre)) {
                        score += 1.4 * w
                    }
                    if de.vibe == e.vibe && de.vibe != "neutral" {
                        score += 0.9 * w
                    }
                }

                // Year era cohesion (±5 yrs bonus, e.g. 2010s classics stay near 2010s!)
                let cYear = s.year ?? 0
                if seedYear > 0 && cYear > 0 {
                    let dy = abs(cYear - seedYear)
                    if dy <= 3 { score += 1.6 }
                    else if dy <= 6 { score += 0.9 }
                    else if dy >= 15 { score -= 1.0 }
                }

                // Genre & album bonuses, strong penalty for back-to-back same artist!
                if !seedGenre.isEmpty && !e.normGenre.isEmpty && (e.normGenre == seedGenre || e.normGenre.contains(seedGenre) || seedGenre.contains(e.normGenre)) { score += 1.9 }
                if !seedAlbum.isEmpty && e.normAlbum == seedAlbum { score += 1.2 }
                if recentArtSet.contains(e.primaryArtistKey) { score -= 6.8 }

                // Subtle taste tie-breaker (capped low so taste NEVER hijacks the current song's vibe!)
                if let aAff = taste.artistScores[e.primaryArtistKey] {
                    score += min(1.5, max(-2.2, aAff * 0.25))
                }
            } else if useGlobalTaste {
                // Global Home feed: capped taste + discovery balance (no single-artist monopoly!)
                if let aAff = taste.artistScores[e.primaryArtistKey] {
                    score += min(3.2, max(-3.0, aAff * 0.55))
                }
                if let lAff = taste.langScores[e.langCode] {
                    score += min(2.2, max(-2.5, lAff * 0.40))
                }
                for (kw, w) in taste.keywordScores where w > 0.3 && e.normAll.contains(kw) {
                    score += min(2.0, w * 0.35)
                }
                if recentArtSet.contains(e.primaryArtistKey) { score -= 2.2 }
                if (s.year ?? 0) >= 2022 { score += 0.45 }
            }

            if isFavorite(s.video_id) { score += isSeedRadio ? 0.9 : 1.4 }
            if cache.isCached(videoId: s.video_id) { score += 0.35 }
            if historyIds.contains(s.video_id) { score -= isSeedRadio ? 5.0 : 1.5 }

            if mood != .auto {
                switch mood {
                case .vi:
                    score += (e.langCode == "vi") ? 9.5 : -6.0
                case .intl:
                    score += (e.langCode != "vi") ? 9.5 : -6.0
                default:
                    var kwHit = false
                    for kw in mood.keywords where e.normAll.contains(kw) {
                        score += 5.5
                        kwHit = true
                    }
                    if !kwHit { score -= 1.8 }
                }
            }
            return (e, score)
        }.sorted { $0.1 > $1.1 }

        // Diversity cap: max 1 track/artist for Radio Autoplay, max 2 for global Home/Station!
        let maxPerArtist = isSeedRadio ? 1 : 2
        var result: [SongSummary] = []
        var artistCounts: [String: Int] = [:]
        for (entry, _) in scored {
            let k = entry.primaryArtistKey
            if (artistCounts[k] ?? 0) >= maxPerArtist { continue }
            artistCounts[k] = (artistCounts[k] ?? 0) + 1
            result.append(entry.song)
            if result.count >= limit { break }
        }
        return result
    }

    private func pickNextSong() -> SongSummary? {
        let seed: SongSummary? = currentSong.map { cur in
            searchById[cur.video_id]?.song ?? SongSummary(
                video_id: cur.video_id,
                title: cur.title,
                artist: cur.artist,
                album: cur.album,
                duration: cur.duration,
                category: cur.category,
                updated_at: nil
            )
        }
        let moodForNext: MoodPreset = activeStationName != nil ? currentMood : .auto
        let picks = recommendedSongs(limit: 12, forMood: moodForNext, useGlobalTaste: seed == nil, seedSong: seed)
        // Smart non-repeating shuffle bag: prefer picks not in recentSongBag
        let fresh = picks.filter { !recentSongBag.contains($0.video_id) }
        let chosen = (fresh.isEmpty ? picks : fresh).prefix(5).shuffled().first ?? playableSongs().first
        if let c = chosen {
            recentSongBag.removeAll { $0 == c.video_id }
            recentSongBag.append(c.video_id)
            if recentSongBag.count > 24 { recentSongBag.removeFirst() }
        }
        return chosen
    }

    func activeLyricText() -> String? {
        guard activeLyricIndex >= 0 && activeLyricIndex < lyrics.count else { return nil }
        return lyrics[activeLyricIndex].text
    }

    func nextLyricText() -> String? {
        let nextIdx = activeLyricIndex + 1
        guard nextIdx >= 0 && nextIdx < lyrics.count else { return nil }
        return lyrics[nextIdx].text
    }

    // MARK: - Lock Screen & Control Center (iOS 12 MPNowPlayingInfoCenter)

    private func pushNowPlayingInfo() {
        guard let song = currentSong else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: song.displayTitle,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0
        ]
        if lockLyricsEnabled, let line = activeLyricText(), !line.isEmpty {
            info[MPMediaItemPropertyArtist] = line
        } else {
            info[MPMediaItemPropertyArtist] = song.displayArtist
        }
        info[MPMediaItemPropertyAlbumTitle] = song.displayArtist

        if let img = currentArtwork {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func setStatus(_ msg: String) {
        statusMessage = msg
        NotificationCenter.default.post(name: .zmStatusMessage, object: nil)
    }

    static func formatTime(_ sec: Double) -> String {
        guard sec.isFinite && sec >= 0 else { return "0:00" }
        let total = Int(sec)
        return String(format: "%d:%02d", total / 60, total % 60)
    }
}
