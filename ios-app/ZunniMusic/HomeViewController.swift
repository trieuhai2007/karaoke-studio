import UIKit

/// Apple Music (iOS 12) editorial discovery tab ("Khám phá" — inspired by Radio/For You):
/// Large Title, hairline dividers, uppercase red micro-headers, Minimalist Find Your Mood,
/// and square-artwork carousels.
final class HomeViewController: UIViewController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared

    private let scrollView = UIScrollView()
    private let contentStack = UIStackView()
    private let settingsBtn = UIButton(type: .system)
    private let brandLabel = UILabel()

    private let moodStack = UIStackView()
    private var moodCards: [MoodPreset: UIButton] = [:]

    private let mixSection = UIStackView()
    private let mixScroll = UIScrollView()
    private let mixStack = UIStackView()
    private var dailyMixes: [MusicPlayerService.DailyMixItem] = []

    private let featuredSection = UIStackView()
    private let featuredScroll = UIScrollView()
    private let featuredStack = UIStackView()
    private var featuredItems: [(playlist: FeaturedPlaylist, songs: [SongSummary])] = []

    private let recentSection = UIStackView()
    private let recentScroll = UIScrollView()
    private let recentStack = UIStackView()

    private let recSection = UIStackView()
    private let recReasonLbl = UILabel()
    private let recScroll = UIScrollView()
    private let recStack = UIStackView()

    private let albumSection = UIStackView()
    private let albumScroll = UIScrollView()
    private let albumStack = UIStackView()

    private let chartsSection = UIStackView()
    private let chartsScroll = UIScrollView()
    private let chartsStack = UIStackView()

    private let refreshControl = UIRefreshControl()
    var onOpenNowPlaying: (() -> Void)?
    var onOpenSettings: (() -> Void)?
    var onOpenAlbum: ((String, [SongSummary]) -> Void)?
    var onOpenFeaturedPlaylist: ((FeaturedPlaylist, [SongSummary]) -> Void)?

    private var albumGroups: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var lastRecKey = ""

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupUI()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(onTrendingUpdated), name: .zmTrendingUpdated, object: nil)
        nc.addObserver(self, selector: #selector(onFeaturedUpdated), name: .zmFeaturedPlaylistsChanged, object: nil)
        nc.addObserver(self, selector: #selector(onSongChanged), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(onStationChanged), name: .zmStationChanged, object: nil)
        nc.addObserver(self, selector: #selector(onCacheUpdated), name: .zmCacheUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.setNavigationBarHidden(true, animated: animated)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        navigationController?.setNavigationBarHidden(false, animated: animated)
    }

    private func setupUI() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = true
        scrollView.refreshControl = refreshControl
        refreshControl.addTarget(self, action: #selector(onPullRefresh), for: .valueChanged)
        view.addSubview(scrollView)

        contentStack.axis = .vertical
        contentStack.spacing = 14
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(contentStack)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: guide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),

            contentStack.topAnchor.constraint(equalTo: scrollView.topAnchor, constant: 6),
            contentStack.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor),
            contentStack.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor),
            contentStack.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor, constant: -90),
            contentStack.widthAnchor.constraint(equalTo: scrollView.widthAnchor)
        ])

        // Apple Music iOS 12 Large Title header (edge-to-edge carousels, 20pt side padding on headers only!)
        settingsBtn.setTitle("Cài đặt", for: .normal)
        settingsBtn.titleLabel?.font = UIFont.systemFont(ofSize: 17, weight: .regular)
        settingsBtn.addTarget(self, action: #selector(onTapSettings), for: .touchUpInside)
        let topActionRow = UIStackView(arrangedSubviews: [UIView(), settingsBtn])
        topActionRow.axis = .horizontal
        topActionRow.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        topActionRow.isLayoutMarginsRelativeArrangement = true
        contentStack.addArrangedSubview(topActionRow)
        contentStack.setCustomSpacing(2, after: topActionRow)

        brandLabel.text = "Khám phá"
        brandLabel.font = UIFont.systemFont(ofSize: 34, weight: .bold)
        let brandWrap = UIStackView(arrangedSubviews: [brandLabel])
        brandWrap.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        brandWrap.isLayoutMarginsRelativeArrangement = true
        contentStack.addArrangedSubview(brandWrap)
        contentStack.setCustomSpacing(10, after: brandWrap)

        contentStack.addArrangedSubview(makeDivider())

        // Editorial Find Your Mood (Minimalist)
        let moodTitle = UILabel()
        moodTitle.text = "Find Your Mood"
        moodTitle.font = UIFont.systemFont(ofSize: 21, weight: .bold)
        moodTitle.tag = 401
        let moodTitleWrap = UIStackView(arrangedSubviews: [moodTitle])
        moodTitleWrap.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        moodTitleWrap.isLayoutMarginsRelativeArrangement = true
        contentStack.addArrangedSubview(moodTitleWrap)
        contentStack.setCustomSpacing(10, after: moodTitleWrap)

        let moodScroll = UIScrollView()
        moodScroll.showsHorizontalScrollIndicator = false
        moodScroll.contentInset = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        moodScroll.translatesAutoresizingMaskIntoConstraints = false
        moodStack.axis = .horizontal
        moodStack.spacing = 10
        moodStack.translatesAutoresizingMaskIntoConstraints = false
        moodScroll.addSubview(moodStack)
        contentStack.addArrangedSubview(moodScroll)
        NSLayoutConstraint.activate([
            moodScroll.heightAnchor.constraint(equalToConstant: 84),
            moodStack.topAnchor.constraint(equalTo: moodScroll.topAnchor),
            moodStack.bottomAnchor.constraint(equalTo: moodScroll.bottomAnchor),
            moodStack.leadingAnchor.constraint(equalTo: moodScroll.leadingAnchor),
            moodStack.trailingAnchor.constraint(equalTo: moodScroll.trailingAnchor)
        ])

        for (idx, mood) in MoodPreset.allCases.enumerated() {
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.layer.cornerRadius = 8
            card.layer.borderWidth = 0.5
            card.tag = idx
            card.widthAnchor.constraint(equalToConstant: 136).isActive = true
            card.heightAnchor.constraint(equalToConstant: 82).isActive = true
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
                iconView.topAnchor.constraint(equalTo: card.topAnchor, constant: 11),
                iconView.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 11),
                iconView.widthAnchor.constraint(equalToConstant: 20),
                iconView.heightAnchor.constraint(equalToConstant: 20),

                nameLbl.topAnchor.constraint(equalTo: iconView.bottomAnchor, constant: 10),
                nameLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 11),
                nameLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -10),

                subLbl.topAnchor.constraint(equalTo: nameLbl.bottomAnchor, constant: 1),
                subLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 11),
                subLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -10)
            ])
            moodCards[mood] = card
            moodStack.addArrangedSubview(card)
        }

        // Apple Music editorial sections with red uppercase micro-labels (like Radio screenshot)
        buildEditorialSection(container: mixSection, kicker: "DÀNH RIÊNG CHO BẠN", title: "Mix cho bạn", subtitleLabel: nil, scroll: mixScroll, stack: mixStack, height: 162)
        buildEditorialSection(container: featuredSection, kicker: "PLAYLIST NỔI BẬT", title: "Tuyển chọn theo mùa", subtitleLabel: nil, scroll: featuredScroll, stack: featuredStack, height: 176)
        featuredSection.isHidden = true
        buildEditorialSection(container: chartsSection, kicker: "BẢNG XẾP HẠNG", title: "Thịnh hành hôm nay", subtitleLabel: nil, scroll: chartsScroll, stack: chartsStack)
        chartsSection.isHidden = true
        buildEditorialSection(container: recentSection, kicker: "NGHE GẦN ĐÂY", title: "Tiếp tục nghe", subtitleLabel: nil, scroll: recentScroll, stack: recentStack)
        buildEditorialSection(container: recSection, kicker: "DÀNH CHO BẠN", title: "Gợi ý theo xu hướng", subtitleLabel: recReasonLbl, scroll: recScroll, stack: recStack)
        buildEditorialSection(container: albumSection, kicker: "ALBUM NỔI BẬT", title: "Mới cập nhật", subtitleLabel: nil, scroll: albumScroll, stack: albumStack)
    }

    private func makeDivider() -> UIView {
        let wrap = UIView()
        wrap.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
        let v = UIView()
        v.translatesAutoresizingMaskIntoConstraints = false
        v.tag = 999
        wrap.addSubview(v)
        NSLayoutConstraint.activate([
            v.topAnchor.constraint(equalTo: wrap.topAnchor),
            v.bottomAnchor.constraint(equalTo: wrap.bottomAnchor),
            v.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 20),
            v.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -20)
        ])
        return wrap
    }

    private func buildEditorialSection(container: UIStackView, kicker: String, title: String, subtitleLabel: UILabel?, scroll: UIScrollView, stack: UIStackView, height: CGFloat = 176) {
        container.axis = .vertical
        container.spacing = 6
        container.addArrangedSubview(makeDivider())
        container.setCustomSpacing(12, after: container.arrangedSubviews.last!)

        let headerBox = UIStackView()
        headerBox.axis = .vertical
        headerBox.spacing = 2
        headerBox.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        headerBox.isLayoutMarginsRelativeArrangement = true

        let kLbl = UILabel()
        kLbl.text = kicker
        kLbl.font = UIFont.systemFont(ofSize: 11, weight: .bold)
        kLbl.tag = 501
        headerBox.addArrangedSubview(kLbl)

        let tLbl = UILabel()
        tLbl.text = title
        tLbl.font = UIFont.systemFont(ofSize: 21, weight: .bold)
        tLbl.tag = 401
        headerBox.addArrangedSubview(tLbl)
        if let sub = subtitleLabel {
            sub.font = UIFont.systemFont(ofSize: 13, weight: .regular)
            sub.numberOfLines = 1
            sub.tag = 402
            headerBox.addArrangedSubview(sub)
        }
        container.addArrangedSubview(headerBox)
        container.setCustomSpacing(10, after: headerBox)

        scroll.showsHorizontalScrollIndicator = false
        scroll.alwaysBounceHorizontal = true
        scroll.clipsToBounds = false
        scroll.contentInset = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        scroll.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .horizontal
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        container.addArrangedSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.heightAnchor.constraint(equalToConstant: height),
            stack.topAnchor.constraint(equalTo: scroll.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
            stack.heightAnchor.constraint(equalTo: scroll.heightAnchor)
        ])
        contentStack.addArrangedSubview(container)
    }

    @objc private func onPullRefresh() {
        svc.refreshCatalog(force: true)
        svc.refreshTrendingCharts(force: true)
        svc.refreshFeaturedPlaylists(force: true)
    }
    @objc private func onFeaturedUpdated() {
        populateFeaturedPlaylists()
    }
    @objc private func onTrendingUpdated() {
        let chartSongs = svc.trendingChartSongs(limit: 16)
        populateSongCarousel(stack: chartsStack, songs: chartSongs, section: chartsSection)
    }
    @objc private func onCatalogUpdated() {
        refreshControl.endRefreshing()
        refreshAll(force: true)
    }
    @objc private func onSongChanged() {
        refreshRecent()
        recReasonLbl.text = svc.recommendationReasonText()
    }
    @objc private func onStationChanged() {
        styleMoodCards()
    }
    @objc private func onCacheUpdated() {
        refreshRecent()
        let chartSongs = svc.trendingChartSongs(limit: 16)
        populateSongCarousel(stack: chartsStack, songs: chartSongs, section: chartsSection)
        if !recSongsCache.isEmpty {
            populateSongCarousel(stack: recStack, songs: recSongsCache, section: recSection)
        }
    }
    @objc private func onTapSettings() { onOpenSettings?() }

    @objc private func onTapMood(_ sender: UIButton) {
        let all = MoodPreset.allCases
        guard sender.tag >= 0 && sender.tag < all.count else { return }
        let mood = all[sender.tag]
        // Launch live Mood Station & open Now Playing immediately!
        svc.startMoodStation(mood)
        styleMoodCards()
        onOpenNowPlaying?()
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        settingsBtn.setTitleColor(p.accent, for: .normal)
        brandLabel.textColor = p.text
        refreshControl.tintColor = p.subText

        func applyRecursive(_ v: UIView) {
            if v.tag == 999 { v.backgroundColor = p.border }
            if v.tag == 401, let l = v as? UILabel { l.textColor = p.text }
            if v.tag == 402, let l = v as? UILabel { l.textColor = p.subText }
            if v.tag == 501, let l = v as? UILabel { l.textColor = p.accent }
            for sub in v.subviews { applyRecursive(sub) }
        }
        applyRecursive(contentStack)

        styleMoodCards()
        refreshAll(force: true)
        setNeedsStatusBarAppearanceUpdate()
    }

    private func styleMoodCards() {
        let p = theme.palette
        UIView.animate(withDuration: 0.22, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            for (mood, card) in self.moodCards {
                let active = (mood == self.svc.currentMood)
                card.backgroundColor = active ? p.accent : p.surface
                card.layer.borderColor = (active ? p.accent : p.border).cgColor
                (card.viewWithTag(101) as? UIImageView)?.tintColor = active ? .white : p.text
                (card.viewWithTag(102) as? UILabel)?.textColor = active ? .white : p.text
                (card.viewWithTag(103) as? UILabel)?.textColor = active ? UIColor(white: 1.0, alpha: 0.85) : p.subText
            }
        }, completion: nil)
    }

    private var recSongsCache: [SongSummary] = []
    private var recentSongsCache: [SongSummary] = []

    private func refreshAll(force: Bool) {
        let readyCount = svc.availableIds.isEmpty ? svc.library.count : svc.availableIds.count
        let key = "\(svc.currentMood.rawValue)|\(readyCount)|\(svc.library.count)|\(theme.isDarkMode)"
        if !force && key == lastRecKey { return }
        lastRecKey = key

        recReasonLbl.text = svc.recommendationReasonText()
        populateDailyMixes()
        populateFeaturedPlaylists()
        let chartSongs = svc.trendingChartSongs(limit: 16)
        populateSongCarousel(stack: chartsStack, songs: chartSongs, section: chartsSection)
        // Compute carousels on main run-loop slice (safe, < 2ms with precomputed searchIndex, zero data race!)
        let recents = svc.recentSongs(limit: 12)
        let recs = svc.recommendedSongs(limit: 14, forMood: .auto, useGlobalTaste: true, seedSong: nil)
        let albs = svc.topAlbums(limit: 14)
        self.recentSongsCache = recents
        self.recSongsCache = recs
        self.albumGroups = albs
        self.populateSongCarousel(stack: self.recentStack, songs: recents, section: self.recentSection)
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.lastRecKey == key else { return }
            self.populateSongCarousel(stack: self.recStack, songs: recs, section: self.recSection)
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.lastRecKey == key else { return }
            self.populateAlbumCarousel()
        }
    }

    private func refreshRecent() {
        let recents = svc.recentSongs(limit: 12)
        recentSongsCache = recents
        populateSongCarousel(stack: recentStack, songs: recents, section: recentSection)
    }

    private func populateDailyMixes() {
        clearStack(mixStack)
        dailyMixes = svc.dailyMixItems()
        mixSection.isHidden = svc.searchIndex.isEmpty
        guard !mixSection.isHidden else { return }
        for (idx, item) in dailyMixes.enumerated() {
            let card = ZMGradientButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.widthAnchor.constraint(equalToConstant: 146).isActive = true
            card.heightAnchor.constraint(equalToConstant: 162).isActive = true
            card.applyStyle(base: item.color, radius: ZM.Radius.m)
            card.tag = idx
            card.addTarget(self, action: #selector(onTapDailyMix(_:)), for: .touchUpInside)
            card.enableSpringTap()

            let art = UIImageView()
            art.translatesAutoresizingMaskIntoConstraints = false
            art.layer.cornerRadius = 6
            art.clipsToBounds = true
            art.contentMode = .scaleAspectFill
            art.backgroundColor = UIColor(white: 1.0, alpha: 0.16)
            art.transform = CGAffineTransform(rotationAngle: 0.24)
            art.isUserInteractionEnabled = false
            if let vid = item.sampleVideoId {
                if let cached = svc.cachedThumbnail(videoId: vid) { art.image = cached }
                else { svc.fetchThumbnail(videoId: vid) { img in art.image = img } }
            }

            let tLbl = UILabel()
            tLbl.translatesAutoresizingMaskIntoConstraints = false
            tLbl.text = item.title
            tLbl.textColor = .white
            tLbl.font = UIFont.systemFont(ofSize: 17, weight: .bold)
            tLbl.isUserInteractionEnabled = false

            let sLbl = UILabel()
            sLbl.translatesAutoresizingMaskIntoConstraints = false
            sLbl.text = item.subtitle
            sLbl.textColor = UIColor(white: 1.0, alpha: 0.85)
            sLbl.font = UIFont.systemFont(ofSize: 12, weight: .medium)
            sLbl.numberOfLines = 2
            sLbl.isUserInteractionEnabled = false

            card.clipView.addSubview(art)
            card.clipView.addSubview(tLbl)
            card.clipView.addSubview(sLbl)
            NSLayoutConstraint.activate([
                tLbl.topAnchor.constraint(equalTo: card.clipView.topAnchor, constant: 14),
                tLbl.leadingAnchor.constraint(equalTo: card.clipView.leadingAnchor, constant: 12),
                tLbl.trailingAnchor.constraint(equalTo: card.clipView.trailingAnchor, constant: -10),
                sLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 3),
                sLbl.leadingAnchor.constraint(equalTo: card.clipView.leadingAnchor, constant: 12),
                sLbl.trailingAnchor.constraint(equalTo: card.clipView.trailingAnchor, constant: -12),
                art.widthAnchor.constraint(equalToConstant: 78),
                art.heightAnchor.constraint(equalToConstant: 78),
                art.trailingAnchor.constraint(equalTo: card.clipView.trailingAnchor, constant: 8),
                art.bottomAnchor.constraint(equalTo: card.clipView.bottomAnchor, constant: 10)
            ])
            mixStack.addArrangedSubview(card)
        }
    }

    private func populateFeaturedPlaylists() {
        clearStack(featuredStack)
        if let kLbl = featuredSection.viewWithTag(501) as? UILabel {
            kLbl.text = svc.featuredSectionKicker
        }
        if let tLbl = featuredSection.viewWithTag(401) as? UILabel {
            tLbl.text = svc.featuredSectionTitle
        }
        featuredItems = svc.featuredPlaylists.compactMap { pl in
            let items = svc.songs(for: pl)
            return items.isEmpty ? nil : (playlist: pl, songs: items)
        }
        featuredSection.isHidden = featuredItems.isEmpty
        guard !featuredSection.isHidden else { return }

        let p = theme.palette
        for (idx, item) in featuredItems.enumerated() {
            let pl = item.playlist
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.widthAnchor.constraint(equalToConstant: 132).isActive = true
            card.heightAnchor.constraint(equalToConstant: 176).isActive = true
            card.tag = idx
            card.addTarget(self, action: #selector(onTapFeaturedCard(_:)), for: .touchUpInside)
            card.enableSpringTap()

            let artShadowWrap = UIView()
            artShadowWrap.translatesAutoresizingMaskIntoConstraints = false
            artShadowWrap.isUserInteractionEnabled = false
            artShadowWrap.layer.shadowColor = UIColor.black.cgColor
            artShadowWrap.layer.shadowOpacity = 0.18
            artShadowWrap.layer.shadowRadius = 7
            artShadowWrap.layer.shadowOffset = CGSize(width: 0, height: 4)
            artShadowWrap.layer.shadowPath = UIBezierPath(roundedRect: CGRect(x: 0, y: 0, width: 132, height: 132), cornerRadius: 8).cgPath

            let imgView = UIImageView(image: EditorialCovers.cover(for: pl))
            imgView.translatesAutoresizingMaskIntoConstraints = false
            imgView.backgroundColor = p.surface
            imgView.contentMode = .scaleAspectFill
            imgView.clipsToBounds = true
            imgView.layer.cornerRadius = 8
            imgView.layer.borderWidth = 0.5
            imgView.layer.borderColor = UIColor(white: p.isDark ? 1.0 : 0.0, alpha: 0.10).cgColor
            imgView.isUserInteractionEnabled = false
            if !(pl.cover_url ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                svc.fetchFeaturedCover(for: pl) { [weak imgView] img in
                    imgView?.image = img
                }
            }
            artShadowWrap.addSubview(imgView)

            let tLbl = UILabel()
            tLbl.translatesAutoresizingMaskIntoConstraints = false
            tLbl.text = pl.title
            tLbl.textColor = p.text
            tLbl.font = UIFont.systemFont(ofSize: 13.5, weight: .semibold)
            tLbl.numberOfLines = 1
            tLbl.isUserInteractionEnabled = false

            let aLbl = UILabel()
            aLbl.translatesAutoresizingMaskIntoConstraints = false
            aLbl.text = "\(item.songs.count) bài · \(pl.subtitle)"
            aLbl.textColor = p.subText
            aLbl.font = UIFont.systemFont(ofSize: 12, weight: .regular)
            aLbl.numberOfLines = 1
            aLbl.isUserInteractionEnabled = false

            card.addSubview(artShadowWrap)
            card.addSubview(tLbl)
            card.addSubview(aLbl)

            NSLayoutConstraint.activate([
                artShadowWrap.topAnchor.constraint(equalTo: card.topAnchor),
                artShadowWrap.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                artShadowWrap.trailingAnchor.constraint(equalTo: card.trailingAnchor),
                artShadowWrap.heightAnchor.constraint(equalToConstant: 132),

                imgView.topAnchor.constraint(equalTo: artShadowWrap.topAnchor),
                imgView.bottomAnchor.constraint(equalTo: artShadowWrap.bottomAnchor),
                imgView.leadingAnchor.constraint(equalTo: artShadowWrap.leadingAnchor),
                imgView.trailingAnchor.constraint(equalTo: artShadowWrap.trailingAnchor),

                tLbl.topAnchor.constraint(equalTo: artShadowWrap.bottomAnchor, constant: 6),
                tLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                tLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor),

                aLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 1),
                aLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                aLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor),
                aLbl.bottomAnchor.constraint(lessThanOrEqualTo: card.bottomAnchor)
            ])
            featuredStack.addArrangedSubview(card)
        }
    }

    @objc private func onTapFeaturedCard(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < featuredItems.count else { return }
        let item = featuredItems[sender.tag]
        onOpenFeaturedPlaylist?(item.playlist, item.songs)
    }

    @objc private func onTapDailyMix(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < dailyMixes.count else { return }
        let mix = dailyMixes[sender.tag]
        if let m = mix.mood {
            svc.startMoodStation(m)
        } else {
            svc.startCategoryStation(langCode: mix.langCode, label: mix.title)
        }
        styleMoodCards()
        onOpenNowPlaying?()
    }

    private func clearStack(_ stack: UIStackView) {
        for v in stack.arrangedSubviews {
            stack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
    }

    private func populateSongCarousel(stack: UIStackView, songs: [SongSummary], section: UIStackView) {
        clearStack(stack)
        section.isHidden = songs.isEmpty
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
            let lp = UILongPressGestureRecognizer(target: self, action: #selector(onLongPressSongCard(_:)))
            lp.minimumPressDuration = 0.42
            card.addGestureRecognizer(lp)
            stack.addArrangedSubview(card)
        }
    }

    private func populateAlbumCarousel() {
        clearStack(albumStack)
        albumSection.isHidden = albumGroups.isEmpty
        let p = theme.palette
        for (idx, alb) in albumGroups.enumerated() {
            let card = makeArtworkCard(
                title: alb.name,
                subtitle: alb.artist,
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
        card.widthAnchor.constraint(equalToConstant: 132).isActive = true
        card.heightAnchor.constraint(equalToConstant: 176).isActive = true
        card.enableSpringTap()

        let imgView = UIImageView()
        imgView.translatesAutoresizingMaskIntoConstraints = false
        imgView.backgroundColor = p.surface
        imgView.contentMode = .scaleAspectFill
        imgView.clipsToBounds = true
        imgView.layer.cornerRadius = 6
        imgView.layer.borderWidth = 0.5
        imgView.layer.borderColor = UIColor(white: p.isDark ? 1.0 : 0.0, alpha: 0.08).cgColor
        imgView.isUserInteractionEnabled = false

        let tLbl = UILabel()
        tLbl.translatesAutoresizingMaskIntoConstraints = false
        tLbl.text = title
        tLbl.textColor = p.text
        tLbl.font = UIFont.systemFont(ofSize: 13.5, weight: .regular)
        tLbl.numberOfLines = 1
        tLbl.isUserInteractionEnabled = false

        let aLbl = UILabel()
        aLbl.translatesAutoresizingMaskIntoConstraints = false
        aLbl.text = subtitle
        aLbl.textColor = p.subText
        aLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .regular)
        aLbl.numberOfLines = 1
        aLbl.isUserInteractionEnabled = false

        card.addSubview(imgView)
        card.addSubview(tLbl)
        card.addSubview(aLbl)

        NSLayoutConstraint.activate([
            imgView.topAnchor.constraint(equalTo: card.topAnchor),
            imgView.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            imgView.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            imgView.heightAnchor.constraint(equalToConstant: 132),

            tLbl.topAnchor.constraint(equalTo: imgView.bottomAnchor, constant: 6),
            tLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            tLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor),

            aLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 1),
            aLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            aLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            aLbl.bottomAnchor.constraint(lessThanOrEqualTo: card.bottomAnchor)
        ])

        if let cached = svc.cachedThumbnail(videoId: videoId) {
            imgView.image = cached
        } else {
            svc.fetchThumbnail(videoId: videoId) { img in imgView.image = img }
        }
        return card
    }

    @objc private func onTapSongCard(_ sender: UIButton) {
        guard let vid = sender.accessibilityIdentifier, !vid.isEmpty else { return }
        svc.loadAndPlay(videoId: vid)
        onOpenNowPlaying?()
    }

    @objc private func onLongPressSongCard(_ gr: UILongPressGestureRecognizer) {
        guard gr.state == .began,
              let vid = gr.view?.accessibilityIdentifier,
              let song = svc.searchById[vid]?.song ?? svc.library.first(where: { $0.video_id == vid }) else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        presentSongActionSheet(from: self, song: song)
    }

    @objc private func onTapAlbumCard(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < albumGroups.count else { return }
        let alb = albumGroups[sender.tag]
        onOpenAlbum?(alb.name, alb.songs)
    }
}
