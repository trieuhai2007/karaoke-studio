import UIKit

final class SearchViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let searchBar = UISearchBar()
    private let titleLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)

    var asTabRoot = false

    private var songHits: [SongSummary] = []
    private var albumHits: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var artistHits: [(name: String, representativeId: String, songs: [SongSummary])] = []

    var onSelectSong: (() -> Void)?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Tìm kiếm"
        if !asTabRoot {
            navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Đóng", style: .done, target: self, action: #selector(onClose))
        }

        titleLabel.text = "Tìm kiếm"
        titleLabel.font = UIFont.systemFont(ofSize: 34, weight: .bold)
        titleLabel.isHidden = !asTabRoot
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(titleLabel)

        searchBar.delegate = self
        searchBar.placeholder = "Bài hát, ca sĩ, album..."
        searchBar.searchBarStyle = .minimal
        searchBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(searchBar)

        tableView.backgroundColor = .clear
        tableView.keyboardDismissMode = .onDrag
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = 58
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 84, right: 0)
        tableView.register(ArtworkSongCell.self, forCellReuseIdentifier: ArtworkSongCell.reuseId)
        tableView.tableFooterView = UIView()
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        if asTabRoot {
            NSLayoutConstraint.activate([
                titleLabel.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
                titleLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
                titleLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
                searchBar.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 4)
            ])
        } else {
            searchBar.topAnchor.constraint(equalTo: guide.topAnchor, constant: 4).isActive = true
        }
        NSLayoutConstraint.activate([
            searchBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            searchBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),

            tableView.topAnchor.constraint(equalTo: searchBar.bottomAnchor, constant: 4),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmCacheUpdated, object: nil)
        applyTheme()
        runSearch("")
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if asTabRoot {
            navigationController?.setNavigationBarHidden(true, animated: animated)
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if asTabRoot {
            navigationController?.setNavigationBarHidden(false, animated: animated)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !asTabRoot {
            searchBar.becomeFirstResponder()
        }
    }

    @objc private func onCatalogUpdated() {
        runSearch(searchBar.text ?? "")
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        titleLabel.textColor = p.text
        navigationController?.navigationBar.barStyle = p.isDark ? .black : .default
        navigationController?.navigationBar.isTranslucent = false
        navigationController?.navigationBar.barTintColor = p.tabBg
        navigationController?.navigationBar.tintColor = p.accent
        searchBar.barStyle = p.isDark ? .black : .default
        tableView.separatorColor = p.border
        tableView.reloadData()
    }

    @objc private func onClose() { dismiss(animated: true) }

    private func runSearch(_ q: String) {
        let norm = TextNorm.normalize(q)
        let pool = svc.playableSongs()
        if norm.isEmpty {
            albumHits = []
            artistHits = []
            songHits = Array(pool.prefix(40))
        } else {
            songHits = pool.filter { $0.normalizedSearch.contains(norm) }
            albumHits = svc.allAlbums().filter { TextNorm.normalize($0.name + " " + $0.artist).contains(norm) }
            artistHits = svc.allArtists().filter { TextNorm.normalize($0.name).contains(norm) }
        }
        tableView.reloadData()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) { runSearch(searchText) }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

    func numberOfSections(in tableView: UITableView) -> Int {
        return 3 // 0=Albums, 1=Artists, 2=Songs
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        if section == 0 && albumHits.isEmpty { return 0 }
        if section == 1 && artistHits.isEmpty { return 0 }
        if section == 2 && songHits.isEmpty { return 0 }
        return 34
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        if section == 0 && !albumHits.isEmpty {
            return makeThemedSectionHeader(title: "Album", palette: theme.palette, rightText: "\(albumHits.count)")
        }
        if section == 1 && !artistHits.isEmpty {
            return makeThemedSectionHeader(title: "Nghệ sĩ", palette: theme.palette, rightText: "\(artistHits.count)")
        }
        if section == 2 && !songHits.isEmpty {
            let title = (albumHits.isEmpty && artistHits.isEmpty) ? "Bài hát sẵn sàng" : "Bài hát"
            return makeThemedSectionHeader(title: title, palette: theme.palette, rightText: "\(songHits.count)")
        }
        return nil
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if section == 0 { return min(6, albumHits.count) }
        if section == 1 { return min(6, artistHits.count) }
        return min(80, songHits.count)
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        if indexPath.section == 0 {
            let alb = albumHits[indexPath.row]
            let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as! ArtworkSongCell
            let rep = alb.songs[0]
            cell.configure(song: SongSummary(video_id: alb.representativeId, title: alb.name, artist: alb.artist, album: "\(alb.songs.count) bài", duration: nil, category: rep.category, updated_at: nil), palette: p, isCurrent: false, isCached: false, showArtwork: true)
            cell.moreBtn.isHidden = true
            return cell
        }
        if indexPath.section == 1 {
            let art = artistHits[indexPath.row]
            let cell = tableView.dequeueReusableCell(withIdentifier: "ArtHit") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "ArtHit")
            cell.backgroundColor = .clear
            cell.imageView?.image = TabIcons.artist()
            cell.imageView?.tintColor = p.subText
            cell.textLabel?.text = art.name
            cell.textLabel?.textColor = p.text
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
            cell.detailTextLabel?.text = "\(art.songs.count) bài hát"
            cell.detailTextLabel?.textColor = p.subText
            cell.accessoryType = .disclosureIndicator
            return cell
        }
        let s = songHits[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as! ArtworkSongCell
        cell.moreBtn.isHidden = false
        cell.configure(song: s, palette: p, isCurrent: svc.currentSong?.video_id == s.video_id, isCached: cache.isCached(videoId: s.video_id), showArtwork: true)
        cell.onTapMore = { [weak self] in
            guard let self = self else { return }
            presentSongActionSheet(from: self, song: s)
        }
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.section == 0 {
            let alb = albumHits[indexPath.row]
            let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
            vc.onOpenNowPlaying = { [weak self] in
                guard let self = self else { return }
                if self.asTabRoot {
                    self.onSelectSong?()
                } else {
                    self.dismiss(animated: true) { self.onSelectSong?() }
                }
            }
            navigationController?.pushViewController(vc, animated: true)
            return
        }
        if indexPath.section == 1 {
            let art = artistHits[indexPath.row]
            let vc = MediaDetailViewController(kind: .artist, title: art.name, subtitle: "\(art.songs.count) bài hát", representativeId: art.representativeId, songs: art.songs)
            vc.onOpenNowPlaying = { [weak self] in
                guard let self = self else { return }
                if self.asTabRoot {
                    self.onSelectSong?()
                } else {
                    self.dismiss(animated: true) { self.onSelectSong?() }
                }
            }
            navigationController?.pushViewController(vc, animated: true)
            return
        }
        let s = songHits[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        if asTabRoot {
            onSelectSong?()
        } else {
            dismiss(animated: true) { [weak self] in self?.onSelectSong?() }
        }
    }
}

/// Shared minimalist action sheet for adding any song to Queue, Playlist, or Favorites.
func presentSongActionSheet(from vc: UIViewController, song: SongSummary) {
    let svc = MusicPlayerService.shared
    let sheet = UIAlertController(title: song.displayTitle, message: song.artistAlbumSubtitle, preferredStyle: .actionSheet)
    sheet.addAction(UIAlertAction(title: "Phát kế tiếp", style: .default) { _ in
        svc.addToQueue(song, playNext: true)
    })
    sheet.addAction(UIAlertAction(title: "Thêm vào hàng chờ", style: .default) { _ in
        svc.addToQueue(song, playNext: false)
    })
    let favTitle = svc.isFavorite(song.video_id) ? "Bỏ yêu thích" : "Thêm vào Yêu thích"
    sheet.addAction(UIAlertAction(title: favTitle, style: .default) { _ in
        svc.toggleFavorite(song.video_id)
    })
    let cache = CacheManager.shared
    if cache.isCached(videoId: song.video_id) {
        sheet.addAction(UIAlertAction(title: "Xóa bản tải offline", style: .destructive) { _ in
            cache.removeCached(videoId: song.video_id)
        })
    } else {
        sheet.addAction(UIAlertAction(title: "Tải để nghe offline", style: .default) { _ in
            svc.downloadSongOffline(song) { ok in
                let alert = UIAlertController(title: ok ? "Đã tải offline" : "Tải thất bại", message: ok ? "\(song.displayTitle) đã lưu trên máy." : "Không tải được bài này. Thử lại sau.", preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                vc.present(alert, animated: true)
            }
        })
    }
    sheet.addAction(UIAlertAction(title: "Thêm vào Playlist...", style: .default) { _ in
        presentPlaylistPicker(from: vc, videoId: song.video_id)
    })
    sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
    vc.present(sheet, animated: true)
}

func presentPlaylistPicker(from vc: UIViewController, videoId: String) {
    let svc = MusicPlayerService.shared
    let sheet = UIAlertController(title: "Chọn playlist", message: nil, preferredStyle: .actionSheet)
    sheet.addAction(UIAlertAction(title: "+ Tạo playlist mới", style: .default) { _ in
        let prompt = UIAlertController(title: "Playlist mới", message: nil, preferredStyle: .alert)
        prompt.addTextField { $0.placeholder = "Tên playlist..." }
        prompt.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        prompt.addAction(UIAlertAction(title: "Tạo", style: .default) { _ in
            let pl = svc.createPlaylist(name: prompt.textFields?.first?.text ?? "")
            svc.addSong(videoId, toPlaylist: pl.id)
        })
        vc.present(prompt, animated: true)
    })
    for pl in svc.playlists {
        sheet.addAction(UIAlertAction(title: "\(pl.name) (\(pl.songIds.count))", style: .default) { _ in
            svc.addSong(videoId, toPlaylist: pl.id)
        })
    }
    sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
    vc.present(sheet, animated: true)
}
