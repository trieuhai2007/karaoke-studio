import UIKit

final class SongListViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let tableView = UITableView(frame: .zero, style: .plain)

    private var listTitle: String
    private var songs: [SongSummary]
    private var playlistId: String?
    var onOpenNowPlaying: (() -> Void)?

    init(title: String, songs: [SongSummary], playlistId: String? = nil) {
        self.listTitle = title
        self.songs = songs
        self.playlistId = playlistId
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = listTitle
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Phát hết", style: .done, target: self, action: #selector(onPlayAll))
        tableView.backgroundColor = .clear
        tableView.dataSource = self
        tableView.delegate = self
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)
        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.separatorColor = p.border
    }

    @objc private func onPlayAll() {
        guard let first = songs.first else { return }
        svc.clearQueue()
        for s in songs.dropFirst() {
            svc.addToQueue(s)
        }
        svc.loadAndPlay(videoId: first.video_id)
        dismiss(animated: true) { [weak self] in
            self?.onOpenNowPlaying?()
        }
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return songs.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let cell = tableView.dequeueReusableCell(withIdentifier: "SLCell") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "SLCell")
        let s = songs[indexPath.row]
        let cached = cache.isCached(videoId: s.video_id)
        cell.backgroundColor = .clear
        cell.textLabel?.text = (cached ? "● " : "") + s.displayTitle
        cell.textLabel?.textColor = p.text
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        cell.detailTextLabel?.text = s.artistAlbumSubtitle
        cell.detailTextLabel?.textColor = p.subText
        cell.detailTextLabel?.font = UIFont.systemFont(ofSize: 12)
        let more = UIButton(type: .system)
        more.setImage(TabIcons.more(), for: .normal)
        more.tintColor = p.subText
        more.frame = CGRect(x: 0, y: 0, width: 32, height: 32)
        more.tag = indexPath.row
        more.addTarget(self, action: #selector(onMore(_:)), for: .touchUpInside)
        cell.accessoryView = more
        return cell
    }

    @objc private func onMore(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < songs.count else { return }
        presentSongActionSheet(from: self, song: songs[sender.tag])
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let s = songs[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        if presentingViewController != nil {
            dismiss(animated: true) { [weak self] in self?.onOpenNowPlaying?() }
        } else {
            onOpenNowPlaying?()
        }
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        guard let pid = playlistId, editingStyle == .delete else { return }
        let removed = songs.remove(at: indexPath.row)
        svc.removeSong(removed.video_id, fromPlaylist: pid)
        tableView.deleteRows(at: [indexPath], with: .automatic)
    }
}

final class LibraryViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let titleLabel = UILabel()
    private let addPlaylistBtn = UIButton(type: .system)
    private let searchBtn = UIButton(type: .system)
    private let settingsBtn = UIButton(type: .system)
    private let chipScroll = UIScrollView()
    private let summaryLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let refresher = UIRefreshControl()

    var onOpenNowPlaying: (() -> Void)?
    var onOpenSearch: (() -> Void)?
    var onOpenSettings: (() -> Void)?
    var onOpenSongList: ((String, [SongSummary], String?) -> Void)?

    private let categories: [(key: String, label: String)] = [
        ("playable", "Sẵn sàng"),
        ("playlist", "Playlist"),
        ("album", "Album"),
        ("cached", "Đã lưu"),
        ("fav", "Yêu thích"),
        ("all", "Tất cả"),
        ("vi", "V-Pop"),
        ("en", "US-UK"),
        ("kr", "K-Pop"),
        ("jp", "J-Pop"),
        ("cn", "C-Pop")
    ]
    private var chipButtons: [String: UIButton] = [:]
    private var activeCat = "playable"
    private var filtered: [SongSummary] = []
    private var albums: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        titleLabel.text = "Thư viện"
        titleLabel.font = UIFont.systemFont(ofSize: 26, weight: .bold)

        addPlaylistBtn.setImage(TabIcons.plus(), for: .normal)
        addPlaylistBtn.layer.cornerRadius = 18
        addPlaylistBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        addPlaylistBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        addPlaylistBtn.addTarget(self, action: #selector(onCreatePlaylist), for: .touchUpInside)
        addPlaylistBtn.enableSpringTap()

        searchBtn.setImage(TabIcons.search(), for: .normal)
        searchBtn.layer.cornerRadius = 18
        searchBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        searchBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        searchBtn.addTarget(self, action: #selector(onTapSearch), for: .touchUpInside)
        searchBtn.enableSpringTap()

        settingsBtn.setImage(TabIcons.settings(), for: .normal)
        settingsBtn.layer.cornerRadius = 18
        settingsBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        settingsBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        settingsBtn.addTarget(self, action: #selector(onTapSettings), for: .touchUpInside)
        settingsBtn.enableSpringTap()

        let header = UIStackView(arrangedSubviews: [titleLabel, UIView(), addPlaylistBtn, searchBtn, settingsBtn])
        header.axis = .horizontal
        header.alignment = .center
        header.spacing = 8
        header.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(header)

        chipScroll.showsHorizontalScrollIndicator = false
        chipScroll.translatesAutoresizingMaskIntoConstraints = false
        let chipStack = UIStackView()
        chipStack.axis = .horizontal
        chipStack.spacing = 8
        chipStack.translatesAutoresizingMaskIntoConstraints = false
        chipScroll.addSubview(chipStack)
        view.addSubview(chipScroll)

        for (idx, cat) in categories.enumerated() {
            let b = UIButton(type: .system)
            b.setTitle(cat.label, for: .normal)
            b.titleLabel?.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
            b.layer.cornerRadius = 14
            b.layer.borderWidth = 1
            b.contentEdgeInsets = UIEdgeInsets(top: 5, left: 12, bottom: 5, right: 12)
            b.tag = idx
            b.addTarget(self, action: #selector(onTapCat(_:)), for: .touchUpInside)
            b.enableSpringTap()
            chipButtons[cat.key] = b
            chipStack.addArrangedSubview(b)
        }

        summaryLabel.text = "Đang tải thư viện..."
        summaryLabel.font = UIFont.systemFont(ofSize: 12)
        summaryLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(summaryLabel)

        tableView.backgroundColor = .clear
        tableView.dataSource = self
        tableView.delegate = self
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 76, right: 0)
        tableView.refreshControl = refresher
        refresher.addTarget(self, action: #selector(onRefresh), for: .valueChanged)
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: guide.topAnchor, constant: 10),
            header.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            header.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            chipScroll.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 12),
            chipScroll.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 14),
            chipScroll.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),
            chipScroll.heightAnchor.constraint(equalToConstant: 32),

            chipStack.topAnchor.constraint(equalTo: chipScroll.topAnchor),
            chipStack.bottomAnchor.constraint(equalTo: chipScroll.bottomAnchor),
            chipStack.leadingAnchor.constraint(equalTo: chipScroll.leadingAnchor),
            chipStack.trailingAnchor.constraint(equalTo: chipScroll.trailingAnchor),

            summaryLabel.topAnchor.constraint(equalTo: chipScroll.bottomAnchor, constant: 8),
            summaryLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            summaryLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            tableView.topAnchor.constraint(equalTo: summaryLabel.bottomAnchor, constant: 4),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmPlaylistsChanged, object: nil)
        nc.addObserver(self, selector: #selector(onSongChanged), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
        applyFilter()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        applyFilter()
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        titleLabel.textColor = p.text
        addPlaylistBtn.backgroundColor = p.chipBg
        addPlaylistBtn.tintColor = p.text
        searchBtn.backgroundColor = p.chipBg
        searchBtn.tintColor = p.text
        settingsBtn.backgroundColor = p.chipBg
        settingsBtn.tintColor = p.text
        summaryLabel.textColor = p.subText
        tableView.separatorColor = p.border
        refresher.tintColor = p.text
        setNeedsStatusBarAppearanceUpdate()
        syncChips()
        tableView.reloadData()
    }

    @objc private func onTapSearch() { onOpenSearch?() }
    @objc private func onTapSettings() { onOpenSettings?() }

    @objc private func onCreatePlaylist() {
        let prompt = UIAlertController(title: "Tạo playlist mới", message: "Lưu cục bộ ngay trên máy.", preferredStyle: .alert)
        prompt.addTextField { $0.placeholder = "Tên playlist..." }
        prompt.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        prompt.addAction(UIAlertAction(title: "Tạo", style: .default) { [weak self] _ in
            let name = prompt.textFields?.first?.text ?? ""
            self?.svc.createPlaylist(name: name)
            self?.activeCat = "playlist"
            self?.syncChips()
            self?.applyFilter()
        })
        present(prompt, animated: true)
    }

    @objc private func onRefresh() {
        svc.refreshCatalog()
    }

    @objc private func onCatalogUpdated() {
        refresher.endRefreshing()
        if !svc.availableIds.isEmpty {
            chipButtons["playable"]?.setTitle("Sẵn sàng (\(svc.availableIds.count))", for: .normal)
        }
        applyFilter()
    }

    @objc private func onSongChanged() {
        tableView.reloadData()
    }

    @objc private func onTapCat(_ sender: UIButton) {
        if sender.tag >= 0 && sender.tag < categories.count {
            activeCat = categories[sender.tag].key
            syncChips()
            applyFilter()
        }
    }

    private func syncChips() {
        let p = theme.palette
        for cat in categories {
            guard let b = chipButtons[cat.key] else { continue }
            let on = (cat.key == activeCat)
            b.backgroundColor = on ? p.accent : p.chipBg
            b.layer.borderColor = (on ? p.accent : p.border).cgColor
            b.setTitleColor(on ? .white : p.text, for: .normal)
        }
    }

    private func applyFilter() {
        if activeCat == "playlist" {
            summaryLabel.text = "\(svc.playlists.count) playlist cá nhân"
            tableView.reloadData()
            return
        }
        if activeCat == "album" {
            albums = svc.allAlbums()
            summaryLabel.text = "\(albums.count) album"
            tableView.reloadData()
            return
        }
        filtered = svc.library.filter { s in
            if activeCat == "playable" && !svc.isAvailable(s.video_id) { return false }
            if activeCat == "cached" && !cache.isCached(videoId: s.video_id) { return false }
            if activeCat == "fav" && !svc.isFavorite(s.video_id) { return false }
            if activeCat != "all" && activeCat != "playable" && activeCat != "cached" && activeCat != "fav" {
                if s.langCode != activeCat { return false }
            }
            return true
        }
        summaryLabel.text = "\(filtered.count) bài hát"
        tableView.reloadData()
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if activeCat == "playlist" { return max(1, svc.playlists.count) }
        if activeCat == "album" { return max(1, albums.count) }
        return filtered.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        if activeCat == "playlist" {
            let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
            cell.backgroundColor = .clear
            if svc.playlists.isEmpty {
                cell.textLabel?.text = "Chưa có playlist nào"
                cell.textLabel?.textColor = p.subText
                cell.detailTextLabel?.text = "Bấm nút + ở góc trên phải để tạo."
                cell.detailTextLabel?.textColor = p.subText
                cell.selectionStyle = .none
                return cell
            }
            let pl = svc.playlists[indexPath.row]
            cell.imageView?.image = TabIcons.playlistCover()
            cell.imageView?.tintColor = p.text
            cell.textLabel?.text = pl.name
            cell.textLabel?.textColor = p.text
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
            cell.detailTextLabel?.text = "\(pl.songIds.count) bài hát"
            cell.detailTextLabel?.textColor = p.subText
            cell.accessoryType = .disclosureIndicator
            return cell
        }
        if activeCat == "album" {
            let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
            cell.backgroundColor = .clear
            if albums.isEmpty {
                cell.textLabel?.text = "Đang cập nhật thông tin album..."
                cell.textLabel?.textColor = p.subText
                cell.selectionStyle = .none
                return cell
            }
            let alb = albums[indexPath.row]
            cell.imageView?.image = TabIcons.albumDisc()
            cell.imageView?.tintColor = p.text
            cell.textLabel?.text = alb.name
            cell.textLabel?.textColor = p.text
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
            cell.detailTextLabel?.text = "\(alb.artist) · \(alb.songs.count) bài"
            cell.detailTextLabel?.textColor = p.subText
            cell.accessoryType = .disclosureIndicator
            return cell
        }

        let cell = tableView.dequeueReusableCell(withIdentifier: "SongCell") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "SongCell")
        let s = filtered[indexPath.row]
        let isPlaying = (svc.currentSong?.video_id == s.video_id)
        let ready = svc.isAvailable(s.video_id)
        let cached = cache.isCached(videoId: s.video_id)

        cell.backgroundColor = isPlaying ? p.lyricActiveBg : .clear
        cell.textLabel?.text = (cached ? "● " : "") + s.displayTitle
        cell.textLabel?.textColor = ready ? p.text : p.subText.withAlphaComponent(0.5)
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: isPlaying ? .bold : .semibold)
        cell.detailTextLabel?.text = s.artistAlbumSubtitle
        cell.detailTextLabel?.textColor = ready ? p.subText : p.subText.withAlphaComponent(0.4)
        cell.detailTextLabel?.font = UIFont.systemFont(ofSize: 12)
        let more = UIButton(type: .system)
        more.setImage(TabIcons.more(), for: .normal)
        more.tintColor = p.subText
        more.frame = CGRect(x: 0, y: 0, width: 32, height: 32)
        more.tag = indexPath.row
        more.addTarget(self, action: #selector(onTapMore(_:)), for: .touchUpInside)
        cell.accessoryView = more
        return cell
    }

    @objc private func onTapMore(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < filtered.count else { return }
        presentSongActionSheet(from: self, song: filtered[sender.tag])
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if activeCat == "playlist" {
            guard !svc.playlists.isEmpty else { return }
            let pl = svc.playlists[indexPath.row]
            let byId = Dictionary(uniqueKeysWithValues: svc.library.map { ($0.video_id, $0) })
            let items = pl.songIds.compactMap { byId[$0] }
            onOpenSongList?(pl.name, items, pl.id)
            return
        }
        if activeCat == "album" {
            guard !albums.isEmpty else { return }
            let alb = albums[indexPath.row]
            onOpenSongList?(alb.name, alb.songs, nil)
            return
        }
        let s = filtered[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        onOpenNowPlaying?()
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        if activeCat == "playlist", !svc.playlists.isEmpty, editingStyle == .delete {
            svc.deletePlaylist(id: svc.playlists[indexPath.row].id)
            applyFilter()
        }
    }
}
