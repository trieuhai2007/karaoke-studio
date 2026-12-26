import AVFoundation
import Foundation
import MediaPlayer
import UIKit

enum RepeatMode: Int {
    case off = 0
    case all = 1
    case one = 2
}

extension Notification.Name {
    static let zmLibraryUpdated = Notification.Name("zmLibraryUpdated")
    static let zmSongChanged = Notification.Name("zmSongChanged")
    static let zmPlaybackStateChanged = Notification.Name("zmPlaybackStateChanged")
    static let zmProgressUpdated = Notification.Name("zmProgressUpdated")
    static let zmLyricChanged = Notification.Name("zmLyricChanged")
    static let zmArtworkUpdated = Notification.Name("zmArtworkUpdated")
    static let zmStatusMessage = Notification.Name("zmStatusMessage")
}

final class MusicPlayerService {
    static let shared = MusicPlayerService()

    let baseURL = "https://karaoke-media-gateway.karaohyeah.workers.dev"

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 60
        return URLSession(configuration: cfg)
    }()

    private var player: AVPlayer?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var currentTask: URLSessionDataTask?
    private var artworkTask: URLSessionDataTask?
    private let artworkCache = NSCache<NSString, UIImage>()

    private(set) var library: [SongSummary] = []
    private(set) var availableIds: Set<String> = []
    private(set) var currentSong: SongDetail?
    private(set) var currentArtwork: UIImage?
    private(set) var lyrics: [LyricLine] = []
    private(set) var activeLyricIndex: Int = -1
    private(set) var isPlaying: Bool = false
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var statusMessage: String = ""

    private var historyIds: [String] = []
    private var favIds: Set<String>
    var shuffleEnabled: Bool = false
    var repeatMode: RepeatMode = .all
    var autoplayEnabled: Bool = true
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

    private init() {
        let savedFavs = UserDefaults.standard.stringArray(forKey: "zm_favs") ?? []
        favIds = Set(savedFavs)
        let savedMoodRaw = UserDefaults.standard.string(forKey: "zm_mood") ?? "auto"
        currentMood = MoodPreset(rawValue: savedMoodRaw) ?? .auto
        if UserDefaults.standard.object(forKey: "zm_lock_lyrics") == nil {
            lockLyricsEnabled = true
        } else {
            lockLyricsEnabled = UserDefaults.standard.bool(forKey: "zm_lock_lyrics")
        }
        configureAudioSession()
        configureRemoteCommands()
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
        cmd.playCommand.addTarget { [weak self] _ in
            self?.resume()
            return .success
        }
        cmd.pauseCommand.isEnabled = true
        cmd.pauseCommand.addTarget { [weak self] _ in
            self?.pause()
            return .success
        }
        cmd.togglePlayPauseCommand.isEnabled = true
        cmd.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.togglePlayPause()
            return .success
        }
        cmd.nextTrackCommand.isEnabled = true
        cmd.nextTrackCommand.addTarget { [weak self] _ in
            self?.playNext()
            return .success
        }
        cmd.previousTrackCommand.isEnabled = true
        cmd.previousTrackCommand.addTarget { [weak self] _ in
            self?.playPrevious()
            return .success
        }
        cmd.changePlaybackPositionCommand.isEnabled = true
        cmd.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self?.seek(to: posEvent.positionTime)
            return .success
        }
    }

    // MARK: - Data loading

    func refreshCatalog() {
        let group = DispatchGroup()
        var fetchedSongs: [SongSummary]?
        var fetchedAvail: Set<String>?

        group.enter()
        if let url = URL(string: baseURL + "/api/library") {
            session.dataTask(with: url) { data, _, _ in
                defer { group.leave() }
                guard let data = data else { return }
                if let decoded = try? JSONDecoder().decode(LibraryResponse.self, from: data) {
                    fetchedSongs = decoded.songs
                }
            }.resume()
        } else {
            group.leave()
        }

        group.enter()
        if let url = URL(string: baseURL + "/api/music/available") {
            session.dataTask(with: url) { data, _, _ in
                defer { group.leave() }
                guard let data = data else { return }
                if let decoded = try? JSONDecoder().decode(AvailableResponse.self, from: data) {
                    fetchedAvail = Set(decoded.ids)
                }
            }.resume()
        } else {
            group.leave()
        }

        group.notify(queue: .main) { [weak self] in
            guard let self = self else { return }
            if let avail = fetchedAvail {
                self.availableIds = avail
            }
            if let songs = fetchedSongs {
                self.library = songs
            }
            NotificationCenter.default.post(name: .zmLibraryUpdated, object: nil)
        }
    }

    func isAvailable(_ vid: String) -> Bool {
        if availableIds.isEmpty { return true }
        return availableIds.contains(vid)
    }

    func isFavorite(_ vid: String) -> Bool {
        return favIds.contains(vid)
    }

    func toggleFavorite(_ vid: String) {
        if favIds.contains(vid) {
            favIds.remove(vid)
        } else {
            favIds.insert(vid)
        }
        UserDefaults.standard.set(Array(favIds), forKey: "zm_favs")
        NotificationCenter.default.post(name: .zmLibraryUpdated, object: nil)
    }

    // MARK: - Playback

    func loadAndPlay(videoId: String, pushHistory: Bool = true) {
        currentTask?.cancel()
        setStatus("Đang tải bài hát...")
        guard let encoded = videoId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: baseURL + "/api/songs/" + encoded) else {
            setStatus("Mã bài hát không hợp lệ.")
            return
        }

        currentTask = session.dataTask(with: url) { [weak self] data, _, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let err = err {
                    if (err as NSError).code == NSURLErrorCancelled { return }
                    self.setStatus("Lỗi mạng: " + err.localizedDescription)
                    return
                }
                guard let data = data,
                      let detail = try? JSONDecoder().decode(SongDetail.self, from: data) else {
                    self.setStatus("Không đọc được thông tin bài hát.")
                    return
                }
                guard let streamStr = detail.playableURLString,
                      let streamURL = URL(string: streamStr) else {
                    self.setStatus("Bài này chưa có bản gốc (original.mp3) trên kho nhạc.")
                    return
                }

                if pushHistory, self.currentSong?.video_id != detail.video_id {
                    self.historyIds.append(detail.video_id)
                    if self.historyIds.count > 40 { self.historyIds.removeFirst() }
                }

                self.currentSong = detail
                self.currentArtwork = nil
                self.lyrics = LyricsParser.parse(ttml: detail.ttml, lrc: detail.lrc)
                self.activeLyricIndex = -1
                self.currentTime = 0
                self.duration = detail.duration ?? 0
                self.setStatus("")

                self.setupAVPlayer(with: streamURL)
                self.loadArtwork(for: detail)
                NotificationCenter.default.post(name: .zmSongChanged, object: nil)
                NotificationCenter.default.post(name: .zmLyricChanged, object: nil)
                self.pushNowPlayingInfo()
            }
        }
        currentTask?.resume()
    }

    private func setupAVPlayer(with url: URL) {
        if let obs = timeObserver {
            player?.removeTimeObserver(obs)
            timeObserver = nil
        }
        if let endObs = endObserver {
            NotificationCenter.default.removeObserver(endObs)
            endObserver = nil
        }

        let item = AVPlayerItem(url: url)
        if let existing = player {
            existing.replaceCurrentItem(with: item)
        } else {
            player = AVPlayer(playerItem: item)
        }

        configureAudioSession()
        player?.play()
        isPlaying = true
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            self?.handleSongEnded()
        }

        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserver = player?.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            guard let self = self else { return }
            let sec = CMTimeGetSeconds(time)
            if sec.isFinite && sec >= 0 {
                self.currentTime = sec
            }
            if let itemDur = self.player?.currentItem?.duration {
                let d = CMTimeGetSeconds(itemDur)
                if d.isFinite && d > 0 {
                    self.duration = d
                }
            }
            self.updateActiveLyric()
            NotificationCenter.default.post(name: .zmProgressUpdated, object: nil)
        }
    }

    private func loadArtwork(for song: SongDetail) {
        artworkTask?.cancel()
        let key = song.video_id as NSString
        if let cached = artworkCache.object(forKey: key) {
            currentArtwork = cached
            NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
            pushNowPlayingInfo()
            return
        }
        let raw = song.thumbnail ?? (baseURL + "/api/thumb/" + song.video_id)
        guard let url = URL(string: raw) else { return }
        artworkTask = session.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self, let data = data, let img = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard self.currentSong?.video_id == song.video_id else { return }
                self.artworkCache.setObject(img, forKey: key)
                self.currentArtwork = img
                NotificationCenter.default.post(name: .zmArtworkUpdated, object: nil)
                self.pushNowPlayingInfo()
            }
        }
        artworkTask?.resume()
    }

    private func updateActiveLyric() {
        guard !lyrics.isEmpty, let song = currentSong else { return }
        let curMs = currentTime * 1000.0 + (song.offset_ms ?? 0)
        var found = -1
        for (idx, line) in lyrics.enumerated() {
            if line.startMs <= curMs + 160 {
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
        if isPlaying {
            pause()
        } else {
            resume()
        }
    }

    func resume() {
        configureAudioSession()
        player?.play()
        isPlaying = true
        NotificationCenter.default.post(name: .zmPlaybackStateChanged, object: nil)
        pushNowPlayingInfo()
    }

    func pause() {
        player?.pause()
        isPlaying = false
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
        guard let next = pickNextSong() else {
            setStatus("Không còn bài hát phù hợp.")
            return
        }
        loadAndPlay(videoId: next.video_id)
    }

    private func handleSongEnded() {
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

    private func pickNextSong() -> SongSummary? {
        let playablePool = availableIds.isEmpty ? library : library.filter { availableIds.contains($0.video_id) }
        guard !playablePool.isEmpty else { return nil }

        let curId = currentSong?.video_id
        var candidates = playablePool.filter { $0.video_id != curId && !historyIds.contains($0.video_id) }
        if candidates.isEmpty {
            candidates = playablePool.filter { $0.video_id != curId }
        }
        if candidates.isEmpty {
            candidates = playablePool
        }

        let curArtist = TextNorm.normalize(currentSong?.displayArtist ?? "")
        let curLang = currentSong?.category?.lowercased() ?? ""

        var best: SongSummary = candidates[0]
        var bestScore: Double = -999
        let sample = candidates.count > 160 ? Array(candidates.shuffled().prefix(160)) : candidates

        for s in sample {
            var score = Double.random(in: 0...2.5)
            if !curArtist.isEmpty && TextNorm.normalize(s.displayArtist) == curArtist {
                score += 1.5
            }
            switch currentMood {
            case .auto:
                if !curLang.isEmpty && s.langCode == curLang { score += 2.2 }
                if isFavorite(s.video_id) { score += 1.0 }
            case .vi:
                score += (s.langCode == "vi") ? 8.0 : -2.0
            case .intl:
                score += (s.langCode != "vi") ? 8.0 : -2.0
            default:
                let hay = s.normalizedSearch
                for kw in currentMood.keywords {
                    if hay.contains(kw) { score += 4.0 }
                }
                if !curLang.isEmpty && s.langCode == curLang { score += 1.2 }
            }
            if score > bestScore {
                bestScore = score
                best = s
            }
        }
        return best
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
        // Exact feature requested by user: when "Lời khóa" is ON, replace the Artist line below Title with the LIVE lyric line!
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
        let m = total / 60
        let s = total % 60
        return String(format: "%d:%02d", m, s)
    }
}
