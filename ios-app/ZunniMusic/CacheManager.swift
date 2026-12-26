import Foundation

final class CacheManager {
    static let shared = CacheManager()

    private let fm = FileManager.default
    private let queue = DispatchQueue(label: "org.karaokestudio.zunnimusic.cache", qos: .utility)
    private let cacheDir: URL
    private let maxCacheKey = "zm_max_cache_mb"
    private var inFlight: Set<String> = []

    /// 0 = disabled, otherwise MB limit (default 500 MB)
    var maxCacheMB: Int {
        didSet {
            UserDefaults.standard.set(maxCacheMB, forKey: maxCacheKey)
            pruneIfNeededAsync()
        }
    }

    private init() {
        let base = fm.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        cacheDir = base.appendingPathComponent("ZunniMusicAudio", isDirectory: true)
        try? fm.createDirectory(at: cacheDir, withIntermediateDirectories: true, attributes: nil)

        if UserDefaults.standard.object(forKey: maxCacheKey) == nil {
            maxCacheMB = 500
        } else {
            maxCacheMB = UserDefaults.standard.integer(forKey: maxCacheKey)
        }
    }

    private func fileURL(for videoId: String) -> URL {
        let safe = videoId.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        return cacheDir.appendingPathComponent("\(safe).mp3")
    }

    func localFileIfCached(videoId: String) -> URL? {
        let target = fileURL(for: videoId)
        guard fm.fileExists(atPath: target.path),
              let attrs = try? fm.attributesOfItem(atPath: target.path),
              let size = attrs[.size] as? Int64,
              size > 8192 else {
            return nil
        }
        // Touch modification date for LRU eviction
        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
        return target
    }

    func isCached(videoId: String) -> Bool {
        let target = fileURL(for: videoId)
        guard let attrs = try? fm.attributesOfItem(atPath: target.path),
              let size = attrs[.size] as? Int64 else { return false }
        return size > 8192
    }

    func cacheInBackground(videoId: String, remoteURL: URL) {
        guard maxCacheMB > 0 else { return }
        queue.async { [weak self] in
            guard let self = self else { return }
            if self.isCached(videoId: videoId) { return }
            if self.inFlight.contains(videoId) { return }
            self.inFlight.insert(videoId)

            let target = self.fileURL(for: videoId)
            let tmp = self.cacheDir.appendingPathComponent("\(target.lastPathComponent).part")

            var req = URLRequest(url: remoteURL)
            req.setValue("ZunniMusic-iOS12/0.3.0", forHTTPHeaderField: "User-Agent")
            let task = URLSession.shared.downloadTask(with: req) { [weak self] loc, resp, err in
                guard let self = self else { return }
                defer {
                    self.queue.async {
                        self.inFlight.remove(videoId)
                    }
                }
                guard err == nil,
                      let loc = loc,
                      let http = resp as? HTTPURLResponse,
                      (200...299).contains(http.statusCode) else {
                    return
                }
                do {
                    if self.fm.fileExists(atPath: tmp.path) {
                        try? self.fm.removeItem(at: tmp)
                    }
                    try self.fm.moveItem(at: loc, to: tmp)
                    let attrs = try self.fm.attributesOfItem(atPath: tmp.path)
                    let size = (attrs[.size] as? Int64) ?? 0
                    guard size > 8192 else {
                        try? self.fm.removeItem(at: tmp)
                        return
                    }
                    if self.fm.fileExists(atPath: target.path) {
                        try? self.fm.removeItem(at: target)
                    }
                    try self.fm.moveItem(at: tmp, to: target)
                    self.pruneLocked()
                } catch {
                    try? self.fm.removeItem(at: tmp)
                }
            }
            task.resume()
        }
    }

    func stats() -> (files: Int, bytes: Int64) {
        guard let items = try? fm.contentsOfDirectory(
            at: cacheDir,
            includingPropertiesForKeys: [.fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return (0, 0)
        }
        var count = 0
        var total: Int64 = 0
        for u in items where u.pathExtension.lowercased() == "mp3" {
            if let v = try? u.resourceValues(forKeys: [.fileSizeKey]), let sz = v.fileSize {
                count += 1
                total += Int64(sz)
            }
        }
        return (count, total)
    }

    func clearAll(completion: (() -> Void)? = nil) {
        queue.async { [weak self] in
            guard let self = self else { return }
            if let items = try? self.fm.contentsOfDirectory(at: self.cacheDir, includingPropertiesForKeys: nil, options: []) {
                for u in items {
                    try? self.fm.removeItem(at: u)
                }
            }
            DispatchQueue.main.async {
                completion?()
            }
        }
    }

    func pruneIfNeededAsync() {
        queue.async { [weak self] in
            self?.pruneLocked()
        }
    }

    private func pruneLocked() {
        if maxCacheMB <= 0 {
            if let items = try? fm.contentsOfDirectory(at: cacheDir, includingPropertiesForKeys: nil, options: []) {
                for u in items where u.pathExtension.lowercased() == "mp3" {
                    try? fm.removeItem(at: u)
                }
            }
            return
        }
        let limitBytes = Int64(maxCacheMB) * 1024 * 1024
        guard let items = try? fm.contentsOfDirectory(
            at: cacheDir,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }

        var entries: [(url: URL, size: Int64, mtime: Date)] = []
        var total: Int64 = 0
        for u in items where u.pathExtension.lowercased() == "mp3" {
            let rv = try? u.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let sz = Int64(rv?.fileSize ?? 0)
            let dt = rv?.contentModificationDate ?? Date.distantPast
            entries.append((u, sz, dt))
            total += sz
        }
        if total <= limitBytes { return }

        entries.sort { $0.mtime < $1.mtime }
        for e in entries {
            if total <= limitBytes { break }
            try? fm.removeItem(at: e.url)
            total -= e.size
        }
    }

    static func formatBytes(_ bytes: Int64) -> String {
        let mb = Double(bytes) / (1024.0 * 1024.0)
        if mb < 10.0 {
            return String(format: "%.1f MB", mb)
        }
        return String(format: "%.0f MB", mb)
    }
}
