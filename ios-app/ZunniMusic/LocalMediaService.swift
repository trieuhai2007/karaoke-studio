import Foundation
import MediaPlayer
import UIKit

struct LocalTrack {
    let persistentId: UInt64
    let title: String
    let artist: String
    let album: String
    let duration: Double
    let assetURL: URL
    let artwork: UIImage?
}

/// Safe public iOS 12+ wrapper around MPMediaQuery to browse & play non-DRM local songs from stock Music.app.
final class LocalMediaService {
    static let shared = LocalMediaService()
    private init() {}

    var authorizationStatus: MPMediaLibraryAuthorizationStatus {
        return MPMediaLibrary.authorizationStatus()
    }

    func fetchLocalTracks(requestPermission: Bool, completion: @escaping ([LocalTrack], MPMediaLibraryAuthorizationStatus) -> Void) {
        let status = MPMediaLibrary.authorizationStatus()
        if status == .authorized {
            DispatchQueue.global(qos: .userInitiated).async {
                let items = Self.readNonDrmItems()
                DispatchQueue.main.async { completion(items, .authorized) }
            }
            return
        }
        if status == .notDetermined && requestPermission {
            MPMediaLibrary.requestAuthorization { newStatus in
                if newStatus == .authorized {
                    DispatchQueue.global(qos: .userInitiated).async {
                        let items = Self.readNonDrmItems()
                        DispatchQueue.main.async { completion(items, .authorized) }
                    }
                } else {
                    DispatchQueue.main.async { completion([], newStatus) }
                }
            }
            return
        }
        completion([], status)
    }

    private static func readNonDrmItems() -> [LocalTrack] {
        guard let items = MPMediaQuery.songs().items else { return [] }
        var out: [LocalTrack] = []
        for item in items {
            // Skip DRM / Apple Music cloud-only tracks without a readable local assetURL
            guard !item.isCloudItem, let url = item.assetURL else { continue }
            let title = (item.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let artist = (item.artist ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let album = (item.albumTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let thumb = item.artwork?.image(at: CGSize(width: 240, height: 240))
            out.append(LocalTrack(
                persistentId: item.persistentID,
                title: title.isEmpty ? "Bài hát trên máy" : title,
                artist: artist.isEmpty ? "Nghệ sĩ không rõ" : artist,
                album: album,
                duration: item.playbackDuration,
                assetURL: url,
                artwork: thumb
            ))
        }
        return out
    }
}
