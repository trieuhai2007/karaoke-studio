import UIKit

/// Stock Apple Music (iOS 12) Library tab:
/// Large Title ("Thư viện") + top-right "Cài đặt" + flat red 21pt drill-down rows
/// separated by 0.5pt hairlines + "Mới thêm gần đây" 2-column square artwork grid.
final class LibraryViewController: UIViewController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared

    private let scrollView = UIScrollView()
    private let contentView = UIView()
    private let settingsBtn = UIButton(type: .system)
    private let titleLabel = UILabel()
    private let menuStack = UIStackView()
    private var menuCountLabels: [Int: UILabel] = [:]
    private let recentHeaderLbl = UILabel()
    private let recentGridStack = UIStackView()
    private let refresher = UIRefreshControl()
    private var recentAlbums: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []

    var onOpenNowPlaying: (() -> Void)?
    var onOpenSettings: (() -> Void)?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupUI()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onDataUpdated), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(onDataUpdated), name: .zmPlaylistsChanged, object: nil)
        nc.addObserver(self, selector: #selector(onDataUpdated), name: .zmPersonalLibraryChanged, object: nil)
        nc.addObserver(self, selector: #selector(onDataUpdated), name: .zmCacheUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
        refreshContent()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.setNavigationBarHidden(true, animated: animated)
        refreshCounts()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        navigationController?.setNavigationBarHidden(false, animated: animated)
    }

    private func setupUI() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = true
        scrollView.refreshControl = refresher
        refresher.addTarget(self, action: #selector(onPullRefresh), for: .valueChanged)
        view.addSubview(scrollView)

        contentView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(contentView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: guide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),

            contentView.topAnchor.constraint(equalTo: scrollView.topAnchor),
            contentView.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor),
            contentView.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor),
            contentView.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor),
            contentView.widthAnchor.constraint(equalTo: scrollView.widthAnchor)
        ])

        // Top-right Apple Music style red text action ("Cài đặt" in place of "Edit")
        settingsBtn.setTitle("Cài đặt", for: .normal)
        settingsBtn.titleLabel?.font = UIFont.systemFont(ofSize: 17, weight: .regular)
        settingsBtn.translatesAutoresizingMaskIntoConstraints = false
        settingsBtn.addTarget(self, action: #selector(onTapSettings), for: .touchUpInside)
        contentView.addSubview(settingsBtn)

        titleLabel.text = "Thư viện"
        titleLabel.font = UIFont.systemFont(ofSize: 34, weight: .bold)
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(titleLabel)

        menuStack.axis = .vertical
        menuStack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(menuStack)

        let items: [(Int, String)] = [
            (0, "Playlist"),
            (1, "Nghệ sĩ"),
            (2, "Album"),
            (3, "Yêu thích"),
            (4, "Đã tải"),
            (5, "Nhạc trên máy")
        ]
        // Top hairline (exact Apple Music iOS 12 Library screenshot)
        menuStack.addArrangedSubview(makeHairline())
        for (tag, label) in items {
            let btn = UIButton(type: .custom)
            btn.tag = tag
            btn.heightAnchor.constraint(equalToConstant: 48).isActive = true
            btn.addTarget(self, action: #selector(onTapMenuRow(_:)), for: .touchUpInside)
            btn.enableSpringTap()

            let tLbl = UILabel()
            tLbl.translatesAutoresizingMaskIntoConstraints = false
            tLbl.text = label
            tLbl.font = UIFont.systemFont(ofSize: 21, weight: .regular)
            tLbl.tag = 201
            tLbl.isUserInteractionEnabled = false

            let cLbl = UILabel()
            cLbl.translatesAutoresizingMaskIntoConstraints = false
            cLbl.font = UIFont.systemFont(ofSize: 14, weight: .regular)
            cLbl.tag = 202
            cLbl.isUserInteractionEnabled = false
            menuCountLabels[tag] = cLbl

            let chev = UILabel()
            chev.translatesAutoresizingMaskIntoConstraints = false
            chev.text = "›"
            chev.font = UIFont.systemFont(ofSize: 22, weight: .light)
            chev.tag = 203
            chev.isUserInteractionEnabled = false

            btn.addSubview(tLbl)
            btn.addSubview(cLbl)
            btn.addSubview(chev)

            NSLayoutConstraint.activate([
                tLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor, constant: 20),
                tLbl.centerYAnchor.constraint(equalTo: btn.centerYAnchor),

                chev.trailingAnchor.constraint(equalTo: btn.trailingAnchor, constant: -18),
                chev.centerYAnchor.constraint(equalTo: btn.centerYAnchor, constant: -1),

                cLbl.trailingAnchor.constraint(equalTo: chev.leadingAnchor, constant: -10),
                cLbl.centerYAnchor.constraint(equalTo: btn.centerYAnchor)
            ])

            menuStack.addArrangedSubview(btn)
            menuStack.addArrangedSubview(makeHairline())
        }

        recentHeaderLbl.text = "Mới thêm gần đây"
        recentHeaderLbl.font = UIFont.systemFont(ofSize: 22, weight: .bold)
        recentHeaderLbl.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(recentHeaderLbl)

        recentGridStack.axis = .vertical
        recentGridStack.spacing = 20
        recentGridStack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(recentGridStack)

        NSLayoutConstraint.activate([
            settingsBtn.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 6),
            settingsBtn.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),

            titleLabel.topAnchor.constraint(equalTo: settingsBtn.bottomAnchor, constant: 2),
            titleLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            titleLabel.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),

            menuStack.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 10),
            menuStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            menuStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            recentHeaderLbl.topAnchor.constraint(equalTo: menuStack.bottomAnchor, constant: 24),
            recentHeaderLbl.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            recentHeaderLbl.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),

            recentGridStack.topAnchor.constraint(equalTo: recentHeaderLbl.bottomAnchor, constant: 12),
            recentGridStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            recentGridStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),
            recentGridStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -92)
        ])
    }

    private func makeHairline() -> UIView {
        let wrap = UIView()
        wrap.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
        wrap.tag = 998
        let line = UIView()
        line.translatesAutoresizingMaskIntoConstraints = false
        line.tag = 999
        wrap.addSubview(line)
        NSLayoutConstraint.activate([
            line.topAnchor.constraint(equalTo: wrap.topAnchor),
            line.bottomAnchor.constraint(equalTo: wrap.bottomAnchor),
            line.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 20),
            line.trailingAnchor.constraint(equalTo: wrap.trailingAnchor)
        ])
        return wrap
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        settingsBtn.setTitleColor(p.accent, for: .normal)
        titleLabel.textColor = p.text
        recentHeaderLbl.textColor = p.text
        refresher.tintColor = p.subText

        for v in menuStack.arrangedSubviews {
            if v.tag == 998 {
                v.viewWithTag(999)?.backgroundColor = p.border
                continue
            }
            (v.viewWithTag(201) as? UILabel)?.textColor = p.accent
            (v.viewWithTag(202) as? UILabel)?.textColor = p.subText
            (v.viewWithTag(203) as? UILabel)?.textColor = p.subText.withAlphaComponent(0.55)
        }
        renderRecentGrid()
        setNeedsStatusBarAppearanceUpdate()
    }

    @objc private func onPullRefresh() { svc.refreshCatalog(force: true) }
    @objc private func onDataUpdated() {
        refresher.endRefreshing()
        refreshContent()
    }

    private func refreshCounts() {
        menuCountLabels[0]?.text = "\(1 + svc.playlists.count)"
        let sa = svc.savedArtistsList().count
        let salb = svc.savedAlbumsList().count
        let fav = svc.favoriteSongs().count
        menuCountLabels[1]?.text = sa > 0 ? "\(sa)" : ""
        menuCountLabels[2]?.text = salb > 0 ? "\(salb)" : ""
        menuCountLabels[3]?.text = fav > 0 ? "\(fav)" : ""
        let cCount = CacheManager.shared.cachedVideoIdsCount()
        menuCountLabels[4]?.text = cCount > 0 ? "\(cCount)" : ""
        menuCountLabels[5]?.text = ""
    }

    private func refreshContent() {
        refreshCounts()
        let saved = svc.savedAlbumsList()
        recentAlbums = saved
        recentHeaderLbl.text = saved.isEmpty ? "Album đã lưu" : "Mới thêm gần đây"
        renderRecentGrid()
    }

    private func renderRecentGrid() {
        for v in recentGridStack.arrangedSubviews {
            recentGridStack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        let p = theme.palette
        if recentAlbums.isEmpty {
            let emptyBox = UIStackView()
            emptyBox.axis = .vertical
            emptyBox.alignment = .center
            emptyBox.spacing = 10
            emptyBox.layoutMargins = UIEdgeInsets(top: 18, left: 8, bottom: 10, right: 8)
            emptyBox.isLayoutMarginsRelativeArrangement = true

            let hint = UILabel()
            hint.text = "Thư viện cá nhân đang trống.\nBấm \"+ Thêm vào Thư viện\" ở trang Album hoặc Nghệ sĩ để lưu vào đây."
            hint.textColor = p.subText
            hint.font = UIFont.systemFont(ofSize: 14)
            hint.textAlignment = .center
            hint.numberOfLines = 0

            let browseAllBtn = UIButton(type: .system)
            browseAllBtn.setTitle("Duyệt toàn bộ kho nhạc (\(svc.playableSongs().count) bài)", for: .normal)
            browseAllBtn.setTitleColor(p.accent, for: .normal)
            browseAllBtn.titleLabel?.font = UIFont.systemFont(ofSize: 14.5, weight: .semibold)
            browseAllBtn.addTarget(self, action: #selector(onTapBrowseGlobal), for: .touchUpInside)

            emptyBox.addArrangedSubview(hint)
            emptyBox.addArrangedSubview(browseAllBtn)
            recentGridStack.addArrangedSubview(emptyBox)
            return
        }
        var idx = 0
        while idx < recentAlbums.count {
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 16
            row.distribution = .fillEqually
            row.alignment = .top

            for col in 0..<2 {
                if idx + col < recentAlbums.count {
                    let alb = recentAlbums[idx + col]
                    row.addArrangedSubview(makeAlbumTile(alb: alb, index: idx + col, palette: p))
                } else {
                    row.addArrangedSubview(UIView())
                }
            }
            recentGridStack.addArrangedSubview(row)
            idx += 2
        }

        let browseAllBtn = UIButton(type: .system)
        browseAllBtn.setTitle("Duyệt toàn bộ kho nhạc (\(svc.playableSongs().count) bài) ›", for: .normal)
        browseAllBtn.setTitleColor(p.accent, for: .normal)
        browseAllBtn.titleLabel?.font = UIFont.systemFont(ofSize: 14.5, weight: .semibold)
        browseAllBtn.contentEdgeInsets = UIEdgeInsets(top: 10, left: 0, bottom: 4, right: 0)
        browseAllBtn.addTarget(self, action: #selector(onTapBrowseGlobal), for: .touchUpInside)
        recentGridStack.addArrangedSubview(browseAllBtn)
    }

    private func makeAlbumTile(alb: (name: String, artist: String, representativeId: String, songs: [SongSummary]), index: Int, palette p: ThemePalette) -> UIButton {
        let btn = UIButton(type: .custom)
        btn.tag = index
        btn.addTarget(self, action: #selector(onTapAlbumTile(_:)), for: .touchUpInside)
        btn.enableSpringTap()

        let art = UIImageView()
        art.translatesAutoresizingMaskIntoConstraints = false
        art.layer.cornerRadius = 6
        art.clipsToBounds = true
        art.contentMode = .scaleAspectFill
        art.backgroundColor = p.surface
        art.layer.borderWidth = 0.5
        art.layer.borderColor = UIColor(white: p.isDark ? 1.0 : 0.0, alpha: 0.08).cgColor
        art.isUserInteractionEnabled = false
        if let cached = svc.cachedThumbnail(videoId: alb.representativeId) {
            art.image = cached
        } else {
            svc.fetchThumbnail(videoId: alb.representativeId) { img in art.image = img }
        }

        let tLbl = UILabel()
        tLbl.translatesAutoresizingMaskIntoConstraints = false
        tLbl.text = alb.name
        tLbl.textColor = p.text
        tLbl.font = UIFont.systemFont(ofSize: 14, weight: .regular)
        tLbl.numberOfLines = 1
        tLbl.isUserInteractionEnabled = false

        let aLbl = UILabel()
        aLbl.translatesAutoresizingMaskIntoConstraints = false
        aLbl.text = alb.artist
        aLbl.textColor = p.subText
        aLbl.font = UIFont.systemFont(ofSize: 13, weight: .regular)
        aLbl.numberOfLines = 1
        aLbl.isUserInteractionEnabled = false

        btn.addSubview(art)
        btn.addSubview(tLbl)
        btn.addSubview(aLbl)

        NSLayoutConstraint.activate([
            art.topAnchor.constraint(equalTo: btn.topAnchor),
            art.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            art.trailingAnchor.constraint(equalTo: btn.trailingAnchor),
            art.heightAnchor.constraint(equalTo: art.widthAnchor),

            tLbl.topAnchor.constraint(equalTo: art.bottomAnchor, constant: 6),
            tLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            tLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor),

            aLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 1),
            aLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            aLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor),
            aLbl.bottomAnchor.constraint(equalTo: btn.bottomAnchor)
        ])
        return btn
    }

    @objc private func onTapSettings() { onOpenSettings?() }

    @objc private func onTapBrowseGlobal() {
        let vc = MediaDetailViewController(kind: .songs, title: "Kho nhạc chung", subtitle: "Sẵn sàng", representativeId: nil, songs: svc.playableSongs())
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onTapMenuRow(_ sender: UIButton) {
        switch sender.tag {
        case 0:
            let vc = PlaylistListViewController()
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        case 1:
            let vc = ArtistListViewController(savedOnly: true)
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        case 2:
            let vc = AlbumGridViewController(savedOnly: true)
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        case 3:
            let favs = svc.favoriteSongs()
            let vc = MediaDetailViewController(kind: .playlist, title: "Yêu thích", subtitle: "Nhạc đã thả tim", representativeId: favs.first?.video_id, songs: favs)
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        case 4:
            let vc = MediaDetailViewController(kind: .songs, title: "Đã tải", subtitle: "Offline", representativeId: nil, songs: svc.cachedSongs())
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        case 5:
            let vc = LocalSongsViewController()
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
        default: break
        }
    }

    @objc private func onTapAlbumTile(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < recentAlbums.count else { return }
        let alb = recentAlbums[sender.tag]
        let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }
}
