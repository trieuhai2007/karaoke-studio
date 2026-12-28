import Foundation

extension Notification.Name {
    static let zmCacheUpdated = Notification.Name("zmCacheUpdated")
}

final class CacheManager {
    static let shared = CacheManager()

    private let fm = FileManager.default
    private let queue = DispatchQueue(label: "org.karaokestudio.zunnimusic.cache", qos: .utility)
    private let cacheDir: URL
    private let maxCacheKey = "zm_max_cache_mb"
    private var inFlight: Set<String> = []
    private let supportedExts = ["m4a", "mp3"]
    private let keysLock = NSLock()
    private var cachedKeys: Set<String> = []
    private var keysIndexed = false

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
        rebuildCachedKeysAsync()
    }

    private func rebuildCachedKeysAsync() {
        queue.async { [weak self] in
            guard let self = self else { return }
            var found: Set<String> = []
            if let items = try? self.fm.contentsOfDirectory(
                at: self.cacheDir,
                includingPropertiesForKeys: [.fileSizeKey],
                options: [.skipsHiddenFiles]
            ) {
                for u in items where self.supportedExts.contains(u.pathExtension.lowercased()) {
                    if let v = try? u.resourceValues(forKeys: [.fileSizeKey]), (v.fileSize ?? 0) > 8192 {
                        found.insert(u.deletingPathExtension().lastPathComponent)
                    }
                }
            }
            self.keysLock.lock()
            self.cachedKeys = found
            self.keysIndexed = true
            self.keysLock.unlock()
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
            }
        }
    }

    private func safeBaseName(_ videoId: String) -> String {
        return videoId.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
    }

    private func fileURL(for videoId: String, ext: String) -> URL {
        return cacheDir.appendingPathComponent("\(safeBaseName(videoId)).\(ext)")
    }

    private func extFromURL(_ url: URL, contentType: String? = nil) -> String {
        let ct = (contentType ?? "").lowercased()
        if ct.contains("audio/mp4") || ct.contains("audio/x-m4a") || ct.contains("audio/aac") {
            return "m4a"
        }
        if ct.contains("audio/mpeg") || ct.contains("audio/mp3") {
            return "mp3"
        }
        let pathExt = url.pathExtension.lowercased()
        return pathExt == "m4a" ? "m4a" : "mp3"
    }

    func localFileIfCached(videoId: String) -> URL? {
        for ext in supportedExts {
            let target = fileURL(for: videoId, ext: ext)
            guard fm.fileExists(atPath: target.path),
                  let attrs = try? fm.attributesOfItem(atPath: target.path),
                  let size = attrs[.size] as? Int64,
                  size > 8192 else {
                continue
            }
            // Touch modification date for LRU eviction
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
            return target
        }
        return nil
    }

    func isCached(videoId: String) -> Bool {
        let key = safeBaseName(videoId)
        keysLock.lock()
        let indexed = keysIndexed
        let hit = cachedKeys.contains(key)
        keysLock.unlock()
        if indexed { return hit }
        return false
    }

    func cachedVideoIdsCount() -> Int {
        keysLock.lock()
        let uniqueCount = Set(cachedKeys.map { $0.hasSuffix("__inst") ? String($0.dropLast(6)) : $0 }).count
        keysLock.unlock()
        return uniqueCount
    }

    func cacheInBackground(videoId: String, remoteURL: URL) {
        guard maxCacheMB > 0 else { return }
        downloadNow(videoId: videoId, remoteURL: remoteURL, bypassLimit: false, completion: nil)
    }

    func downloadNow(videoId: String, remoteURL: URL, bypassLimit: Bool = true, completion: ((Bool) -> Void)? = nil) {
        queue.async { [weak self] in
            guard let self = self else {
                DispatchQueue.main.async { completion?(false) }
                return
            }
            if self.isCached(videoId: videoId) {
                DispatchQueue.main.async { completion?(true) }
                return
            }
            if self.inFlight.contains(videoId) {
                DispatchQueue.main.async { completion?(false) }
                return
            }
            self.inFlight.insert(videoId)

            let tmp = self.cacheDir.appendingPathComponent("\(self.safeBaseName(videoId)).part")
            var req = URLRequest(url: remoteURL)
            req.setValue("ZunniMusic-iOS12/0.5.2", forHTTPHeaderField: "User-Agent")

            let task = URLSession.shared.downloadTask(with: req) { [weak self] loc, resp, err in
                guard let self = self else {
                    DispatchQueue.main.async { completion?(false) }
                    return
                }
                defer {
                    self.queue.async {
                        self.inFlight.remove(videoId)
                    }
                }
                guard err == nil,
                      let loc = loc,
                      let http = resp as? HTTPURLResponse,
                      (200...299).contains(http.statusCode) else {
                    DispatchQueue.main.async { completion?(false) }
                    return
                }
                let ct = (http.allHeaderFields["Content-Type"] as? String) ?? (http.allHeaderFields["content-type"] as? String)
                let finalExt = self.extFromURL(remoteURL, contentType: ct)
                let target = self.fileURL(for: videoId, ext: finalExt)
                do {
                    if self.fm.fileExists(atPath: tmp.path) {
                        try? self.fm.removeItem(at: tmp)
                    }
                    try self.fm.moveItem(at: loc, to: tmp)
                    let attrs = try self.fm.attributesOfItem(atPath: tmp.path)
                    let size = (attrs[.size] as? Int64) ?? 0
                    guard size > 8192 else {
                        try? self.fm.removeItem(at: tmp)
                        DispatchQueue.main.async { completion?(false) }
                        return
                    }
                    if self.fm.fileExists(atPath: target.path) {
                        try? self.fm.removeItem(at: target)
                    }
                    try self.fm.moveItem(at: tmp, to: target)
                    let safeKey = self.safeBaseName(videoId)
                    self.keysLock.lock()
                    self.cachedKeys.insert(safeKey)
                    self.keysLock.unlock()
                    if !bypassLimit {
                        self.pruneLocked()
                    }
                    DispatchQueue.main.async {
                        NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
                        completion?(true)
                    }
                } catch {
                    try? self.fm.removeItem(at: tmp)
                    DispatchQueue.main.async { completion?(false) }
                }
            }
            task.resume()
        }
    }

    func removeCached(videoId: String) {
        queue.async { [weak self] in
            guard let self = self else { return }
            for ext in self.supportedExts {
                let target = self.fileURL(for: videoId, ext: ext)
                if self.fm.fileExists(atPath: target.path) {
                    try? self.fm.removeItem(at: target)
                }
            }
            let safeKey = self.safeBaseName(videoId)
            self.keysLock.lock()
            self.cachedKeys.remove(safeKey)
            self.keysLock.unlock()
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
            }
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
        for u in items where supportedExts.contains(u.pathExtension.lowercased()) {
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
            self.keysLock.lock()
            self.cachedKeys.removeAll()
            self.keysLock.unlock()
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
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
                for u in items where supportedExts.contains(u.pathExtension.lowercased()) {
                    try? fm.removeItem(at: u)
                }
            }
            keysLock.lock()
            cachedKeys.removeAll()
            keysLock.unlock()
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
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
        for u in items where supportedExts.contains(u.pathExtension.lowercased()) {
            let rv = try? u.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let sz = Int64(rv?.fileSize ?? 0)
            let dt = rv?.contentModificationDate ?? Date.distantPast
            entries.append((u, sz, dt))
            total += sz
        }
        if total <= limitBytes { return }

        var didEvict = false
        entries.sort { $0.mtime < $1.mtime }
        for e in entries {
            if total <= limitBytes { break }
            try? fm.removeItem(at: e.url)
            let safeKey = e.url.deletingPathExtension().lastPathComponent
            keysLock.lock()
            cachedKeys.remove(safeKey)
            keysLock.unlock()
            total -= e.size
            didEvict = true
        }
        if didEvict {
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .zmCacheUpdated, object: nil)
            }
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
