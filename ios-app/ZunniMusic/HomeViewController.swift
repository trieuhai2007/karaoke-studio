import UIKit

final class HomeViewController: UIViewController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared

    private let scrollView = UIScrollView()
    private let contentStack = UIStackView()
    private let brandLabel = UILabel()
    private let countBadge = UILabel()
    private let searchBtn = UIButton(type: .system)
    private let settingsBtn = UIButton(type: .system)

    private let moodTitle = UILabel()
    private let moodStack = UIStackView()
    private var moodCards: [MoodPreset: UIButton] = [:]

    private let recentTitle = UILabel()
    private let recentScroll = UIScrollView()
    private let recentStack = UIStackView()

    private let recTitle = UILabel()
    private let recScroll = UIScrollView()
    private let recStack = UIStackView()

    private let albumTitle = UILabel()
    private let albumScroll = UIScrollView()
    private let albumStack = UIStackView()

    private let refreshControl = UIRefreshControl()
    var onOpenNowPlaying: (() -> Void)?
    var onOpenSearch: (() -> Void)?
    var onOpenSettings: (() -> Void)?
    var onOpenAlbum: ((String, [SongSummary]) -> Void)?

    private var albumGroups: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var lastRecKey = ""

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupUI()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(onSongChanged), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
        refreshAll(force: true)
    }

    private func setupUI() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = true
        scrollView.refreshControl = refreshControl
        refreshControl.addTarget(self, action: #selector(onPullRefresh), for: .valueChanged)
        view.addSubview(scrollView)

        contentStack.axis = .vertical
        contentStack.spacing = 18
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(contentStack)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: guide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),

            contentStack.topAnchor.constraint(equalTo: scrollView.topAnchor, constant: 10),
            contentStack.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor, constant: 16),
            contentStack.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor, constant: -16),
            contentStack.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor, constant: -84),
            contentStack.widthAnchor.constraint(equalTo: scrollView.widthAnchor, constant: -32)
        ])

        // Top Header (Brand + Search + Settings top-right)
        brandLabel.text = "Zunni Music"
        brandLabel.font = UIFont.systemFont(ofSize: 26, weight: .bold)

        countBadge.font = UIFont.systemFont(ofSize: 11.5, weight: .medium)
        countBadge.text = ""

        let titleCol = UIStackView(arrangedSubviews: [brandLabel, countBadge])
        titleCol.axis = .vertical
        titleCol.spacing = 1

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

        let header = UIStackView(arrangedSubviews: [titleCol, UIView(), searchBtn, settingsBtn])
        header.axis = .horizontal
        header.alignment = .center
        header.spacing = 10
        contentStack.addArrangedSubview(header)

        // Minimalist "Find Your Mood"
        moodTitle.text = "Find Your Mood"
        moodTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)
        contentStack.addArrangedSubview(moodTitle)
        contentStack.setCustomSpacing(10, after: moodTitle)

        let moodScroll = UIScrollView()
        moodScroll.showsHorizontalScrollIndicator = false
        moodScroll.translatesAutoresizingMaskIntoConstraints = false
        moodStack.axis = .horizontal
        moodStack.spacing = 10
        moodStack.translatesAutoresizingMaskIntoConstraints = false
        moodScroll.addSubview(moodStack)
        contentStack.addArrangedSubview(moodScroll)

        NSLayoutConstraint.activate([
            moodScroll.heightAnchor.constraint(equalToConstant: 88),
            moodStack.topAnchor.constraint(equalTo: moodScroll.topAnchor),
            moodStack.bottomAnchor.constraint(equalTo: moodScroll.bottomAnchor),
            moodStack.leadingAnchor.constraint(equalTo: moodScroll.leadingAnchor),
            moodStack.trailingAnchor.constraint(equalTo: moodScroll.trailingAnchor)
        ])

        for (idx, mood) in MoodPreset.allCases.enumerated() {
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.layer.cornerRadius = 14
            card.layer.borderWidth = 1
            card.tag = idx
            card.widthAnchor.constraint(equalToConstant: 122).isActive = true
            card.heightAnchor.constraint(equalToConstant: 86).isActive = true
            card.addTarget(self, action: #selector(onTapMood(_:)), for: .touchUpInside)
            card.enableSpringTap()

            let iconView = UIImageView(image: MoodIcons.icon(for: mood))
            iconView.translatesAutoresizingMaskIntoConstraints = false
            iconView.contentMode = .scaleAspectFit
            iconView.isUserInteractionEnabled = false
            iconView.tag = 101

            let nameLbl = UILabel()
            nameLbl.translatesAutoresizingMaskIntoConstraints = false
            nameLbl.text = mood.label
            nameLbl.font = UIFont.systemFont(ofSize: 14, weight: .semibold)
            nameLbl.isUserInteractionEnabled = false
            nameLbl.tag = 102

            let subLbl = UILabel()
            subLbl.translatesAutoresizingMaskIntoConstraints = false
            subLbl.text = mood.subtitle
            subLbl.font = UIFont.systemFont(ofSize: 10.5)
            subLbl.numberOfLines = 1
            subLbl.isUserInteractionEnabled = false
            subLbl.tag = 103

            card.addSubview(iconView)
            card.addSubview(nameLbl)
            card.addSubview(subLbl)

            NSLayoutConstraint.activate([
                iconView.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
                iconView.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                iconView.widthAnchor.constraint(equalToConstant: 22),
                iconView.heightAnchor.constraint(equalToConstant: 22),

                nameLbl.topAnchor.constraint(equalTo: iconView.bottomAnchor, constant: 10),
                nameLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                nameLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -10),

                subLbl.topAnchor.constraint(equalTo: nameLbl.bottomAnchor, constant: 2),
                subLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                subLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -10)
            ])

            moodCards[mood] = card
            moodStack.addArrangedSubview(card)
        }

        // Recent section
        recentTitle.text = "Nghe gần đây"
        recentTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)
        contentStack.addArrangedSubview(recentTitle)
        contentStack.setCustomSpacing(10, after: recentTitle)
        setupCarousel(scroll: recentScroll, stack: recentStack, height: 172)

        // Recommended section
        recTitle.text = "Gợi ý cho bạn"
        recTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)
        contentStack.addArrangedSubview(recTitle)
        contentStack.setCustomSpacing(10, after: recTitle)
        setupCarousel(scroll: recScroll, stack: recStack, height: 172)

        // Albums section
        albumTitle.text = "Album nổi bật"
        albumTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)
        contentStack.addArrangedSubview(albumTitle)
        contentStack.setCustomSpacing(10, after: albumTitle)
        setupCarousel(scroll: albumScroll, stack: albumStack, height: 172)
    }

    private func setupCarousel(scroll: UIScrollView, stack: UIStackView, height: CGFloat) {
        scroll.showsHorizontalScrollIndicator = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .horizontal
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        contentStack.addArrangedSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.heightAnchor.constraint(equalToConstant: height),
            stack.topAnchor.constraint(equalTo: scroll.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.trailingAnchor)
        ])
    }

    @objc private func onPullRefresh() {
        svc.refreshCatalog()
    }

    @objc private func onCatalogUpdated() {
        refreshControl.endRefreshing()
        refreshAll(force: true)
    }

    @objc private func onSongChanged() {
        refreshRecent()
    }

    @objc private func onTapSearch() {
        onOpenSearch?()
    }

    @objc private func onTapSettings() {
        onOpenSettings?()
    }

    @objc private func onTapMood(_ sender: UIButton) {
        let all = MoodPreset.allCases
        guard sender.tag >= 0 && sender.tag < all.count else { return }
        svc.currentMood = all[sender.tag]
        styleMoodCards()
        refreshAll(force: true)
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        brandLabel.textColor = p.text
        countBadge.textColor = p.subText
        searchBtn.backgroundColor = p.chipBg
        searchBtn.tintColor = p.text
        settingsBtn.backgroundColor = p.chipBg
        settingsBtn.tintColor = p.text
        moodTitle.textColor = p.text
        recentTitle.textColor = p.text
        recTitle.textColor = p.text
        albumTitle.textColor = p.text
        refreshControl.tintColor = p.text
        styleMoodCards()
        refreshAll(force: true)
        setNeedsStatusBarAppearanceUpdate()
    }

    private func styleMoodCards() {
        let p = theme.palette
        for (mood, card) in moodCards {
            let active = (mood == svc.currentMood)
            card.backgroundColor = active ? p.accent : p.surface
            card.layer.borderColor = (active ? p.accent : p.border).cgColor
            (card.viewWithTag(101) as? UIImageView)?.tintColor = active ? .white : p.text
            (card.viewWithTag(102) as? UILabel)?.textColor = active ? .white : p.text
            (card.viewWithTag(103) as? UILabel)?.textColor = active ? UIColor(white: 1.0, alpha: 0.85) : p.subText
        }
    }

    private func refreshAll(force: Bool) {
        let readyCount = svc.availableIds.isEmpty ? svc.library.count : svc.availableIds.count
        countBadge.text = readyCount > 0 ? "\(readyCount) bài hát sẵn sàng" : "Đang đồng bộ thư viện..."
        refreshRecent()

        let key = "\(svc.currentMood.rawValue)|\(readyCount)|\(svc.library.count)|\(theme.isDarkMode)"
        if !force && key == lastRecKey { return }
        lastRecKey = key

        populateSongCarousel(stack: recStack, songs: svc.recommendedSongs(limit: 14), showHeader: recTitle, scroll: recScroll)
        albumGroups = svc.topAlbums(limit: 14)
        populateAlbumCarousel()
    }

    private func refreshRecent() {
        populateSongCarousel(stack: recentStack, songs: svc.recentSongs(limit: 12), showHeader: recentTitle, scroll: recentScroll)
    }

    private func clearStack(_ stack: UIStackView) {
        for v in stack.arrangedSubviews {
            stack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
    }

    private func populateSongCarousel(stack: UIStackView, songs: [SongSummary], showHeader: UILabel, scroll: UIScrollView) {
        clearStack(stack)
        let hide = songs.isEmpty
        showHeader.isHidden = hide
        scroll.isHidden = hide
        let p = theme.palette
        for song in songs {
            let card = makeArtworkCard(
                title: (cache.isCached(videoId: song.video_id) ? "● " : "") + song.displayTitle,
                subtitle: song.displayArtist,
                videoId: song.video_id,
                palette: p
            )
            card.accessibilityIdentifier = song.video_id
            card.addTarget(self, action: #selector(onTapSongCard(_:)), for: .touchUpInside)
            stack.addArrangedSubview(card)
        }
    }

    private func populateAlbumCarousel() {
        clearStack(albumStack)
        let hide = albumGroups.isEmpty
        albumTitle.isHidden = hide
        albumScroll.isHidden = hide
        let p = theme.palette
        for (idx, alb) in albumGroups.enumerated() {
            let card = makeArtworkCard(
                title: alb.name,
                subtitle: "\(alb.artist) · \(alb.songs.count) bài",
                videoId: alb.representativeId,
                palette: p
            )
            card.tag = idx
            card.addTarget(self, action: #selector(onTapAlbumCard(_:)), for: .touchUpInside)
            albumStack.addArrangedSubview(card)
        }
    }

    private func makeArtworkCard(title: String, subtitle: String, videoId: String, palette p: ThemePalette) -> UIButton {
        let card = UIButton(type: .custom)
        card.translatesAutoresizingMaskIntoConstraints = false
        card.backgroundColor = p.surface
        card.layer.cornerRadius = 12
        card.layer.borderWidth = 1
        card.layer.borderColor = p.border.cgColor
        card.clipsToBounds = true
        card.widthAnchor.constraint(equalToConstant: 126).isActive = true
        card.heightAnchor.constraint(equalToConstant: 168).isActive = true
        card.enableSpringTap()

        let imgView = UIImageView()
        imgView.translatesAutoresizingMaskIntoConstraints = false
        imgView.backgroundColor = p.isDark ? UIColor(white: 0.14, alpha: 1.0) : UIColor(white: 0.88, alpha: 1.0)
        imgView.contentMode = .scaleAspectFill
        imgView.clipsToBounds = true
        imgView.isUserInteractionEnabled = false

        let tLbl = UILabel()
        tLbl.translatesAutoresizingMaskIntoConstraints = false
        tLbl.text = title
        tLbl.textColor = p.text
        tLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .semibold)
        tLbl.numberOfLines = 1
        tLbl.isUserInteractionEnabled = false

        let aLbl = UILabel()
        aLbl.translatesAutoresizingMaskIntoConstraints = false
        aLbl.text = subtitle
        aLbl.textColor = p.subText
        aLbl.font = UIFont.systemFont(ofSize: 11)
        aLbl.numberOfLines = 1
        aLbl.isUserInteractionEnabled = false

        card.addSubview(imgView)
        card.addSubview(tLbl)
        card.addSubview(aLbl)

        NSLayoutConstraint.activate([
            imgView.topAnchor.constraint(equalTo: card.topAnchor),
            imgView.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            imgView.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            imgView.heightAnchor.constraint(equalToConstant: 122),

            tLbl.topAnchor.constraint(equalTo: imgView.bottomAnchor, constant: 6),
            tLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 8),
            tLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -8),

            aLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 2),
            aLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 8),
            aLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -8)
        ])

        svc.fetchThumbnail(videoId: videoId) { img in
            imgView.image = img
        }
        return card
    }

    @objc private func onTapSongCard(_ sender: UIButton) {
        guard let vid = sender.accessibilityIdentifier, !vid.isEmpty else { return }
        svc.loadAndPlay(videoId: vid)
        onOpenNowPlaying?()
    }

    @objc private func onTapAlbumCard(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < albumGroups.count else { return }
        let alb = albumGroups[sender.tag]
        onOpenAlbum?(alb.name, alb.songs)
    }
}
