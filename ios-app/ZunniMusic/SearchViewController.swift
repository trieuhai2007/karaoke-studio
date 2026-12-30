import UIKit

/// Apple Music (iOS 12) + Spotify-inspired Search:
/// - Browse state (empty): 2-column vibrant Topic Cards (V-Pop, K-Pop, US-UK, C-Pop, J-Pop, Dành cho bạn)
///   with tilted bottom-right artwork + recent searches.
/// - Typing state: ultra-fast predictive suggestions (pre-normalized cache, 60ms debounce, zero lag!).
/// - Results state: horizontal filter pills (Tất cả | Bài hát | Nghệ sĩ | Album), ranked Top Result hero card,
///   grouped Album / Artist (circular art) / Song results, and "Có thể bạn sẽ thích" when an album matches!
final class SearchViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
    private enum Mode { case browse, suggestions, results }
    private enum FilterTab: Int, CaseIterable {
        case all = 0, songs = 1, artists = 2, albums = 3
        var title: String {
            switch self {
            case .all: return "Tất cả"
            case .songs: return "Bài hát"
            case .artists: return "Nghệ sĩ"
            case .albums: return "Album"
            }
        }
    }
    private enum TopResult {
        case song(SongSummary)
        case artist(name: String, representativeId: String, songs: [SongSummary])
        case album(name: String, artist: String, representativeId: String, songs: [SongSummary])
    }

    private struct TopicItem {
        let langCode: String
        let title: String
        let subtitle: String
        let color: UIColor
    }

    private let topics: [TopicItem] = [
        TopicItem(langCode: "vi", title: "V-Pop", subtitle: "Nhạc Việt hot", color: UIColor(red: 0.24, green: 0.50, blue: 0.62, alpha: 1.0)),
        TopicItem(langCode: "kr", title: "K-Pop", subtitle: "Hàn Quốc", color: UIColor(red: 0.88, green: 0.16, blue: 0.24, alpha: 1.0)),
        TopicItem(langCode: "en", title: "US-UK", subtitle: "Âu Mỹ", color: UIColor(red: 0.48, green: 0.36, blue: 0.72, alpha: 1.0)),
        TopicItem(langCode: "cn", title: "C-Pop", subtitle: "Hoa ngữ", color: UIColor(red: 0.72, green: 0.22, blue: 0.32, alpha: 1.0)),
        TopicItem(langCode: "jp", title: "J-Pop", subtitle: "Nhật Bản", color: UIColor(red: 0.18, green: 0.44, blue: 0.36, alpha: 1.0)),
        TopicItem(langCode: "mix", title: "Dành cho bạn", subtitle: "Gợi ý theo gu", color: UIColor(red: 0.28, green: 0.32, blue: 0.52, alpha: 1.0))
    ]

    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let searchBar = UISearchBar()
    private let titleLabel = UILabel()
    private let filterScroll = UIScrollView()
    private let filterStack = UIStackView()
    private var filterHeightConstraint: NSLayoutConstraint?
    private var filterBtns: [FilterTab: UIButton] = [:]
    private let tableView = UITableView(frame: .zero, style: .plain)

    private var mode: Mode = .browse
    private var activeFilter: FilterTab = .all
    private var suggestions: [String] = []
    private var recentQueries: [String] = []
    private var suggestWorkItem: DispatchWorkItem?
    private var searchGen: Int = 0

    private var topResult: TopResult?
    private var songHits: [SongSummary] = []
    private var albumHits: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var artistHits: [(name: String, representativeId: String, songs: [SongSummary])] = []
    private var relatedAlbums: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []

    var asTabRoot = false
    var onSelectSong: (() -> Void)?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit {
        suggestWorkItem?.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Tìm kiếm"
        recentQueries = UserDefaults.standard.stringArray(forKey: "zm_recent_searches") ?? []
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
        searchBar.returnKeyType = .search
        searchBar.enablesReturnKeyAutomatically = false
        searchBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(searchBar)

        // Horizontal Spotify-style filter pills (shown only in .results mode)
        filterScroll.showsHorizontalScrollIndicator = false
        filterScroll.contentInset = UIEdgeInsets(top: 0, left: 16, bottom: 0, right: 16)
        filterScroll.isHidden = true
        filterScroll.translatesAutoresizingMaskIntoConstraints = false
        filterStack.axis = .horizontal
        filterStack.spacing = 8
        filterStack.translatesAutoresizingMaskIntoConstraints = false
        filterScroll.addSubview(filterStack)
        for tab in FilterTab.allCases {
            let btn = UIButton(type: .system)
            btn.setTitle(tab.title, for: .normal)
            btn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
            btn.contentEdgeInsets = UIEdgeInsets(top: 6, left: 14, bottom: 6, right: 14)
            btn.layer.cornerRadius = 15
            btn.layer.borderWidth = 0.8
            btn.tag = tab.rawValue
            btn.addTarget(self, action: #selector(onTapFilter(_:)), for: .touchUpInside)
            btn.enableSpringTap()
            filterBtns[tab] = btn
            filterStack.addArrangedSubview(btn)
        }
        view.addSubview(filterScroll)

        tableView.backgroundColor = .clear
        tableView.keyboardDismissMode = .onDrag
        tableView.dataSource = self
        tableView.delegate = self
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 92, right: 0)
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
        let filterH = filterScroll.heightAnchor.constraint(equalToConstant: 0)
        filterHeightConstraint = filterH
        NSLayoutConstraint.activate([
            searchBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            searchBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),

            filterScroll.topAnchor.constraint(equalTo: searchBar.bottomAnchor, constant: 2),
            filterScroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            filterScroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            filterH,

            filterStack.topAnchor.constraint(equalTo: filterScroll.topAnchor, constant: 2),
            filterStack.bottomAnchor.constraint(equalTo: filterScroll.bottomAnchor, constant: -2),
            filterStack.leadingAnchor.constraint(equalTo: filterScroll.leadingAnchor),
            filterStack.trailingAnchor.constraint(equalTo: filterScroll.trailingAnchor),

            tableView.topAnchor.constraint(equalTo: filterScroll.bottomAnchor, constant: 4),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCacheUpdatedOnly), name: .zmCacheUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        applyTheme()
        showBrowseState()
    }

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
        if !asTabRoot { searchBar.becomeFirstResponder() }
    }

    @objc private func onCacheUpdatedOnly() {
        if mode == .results {
            tableView.reloadData()
        }
    }

    @objc private func onCatalogUpdated() {
        if mode == .browse {
            tableView.tableHeaderView = buildBrowseHeader()
        } else if mode == .results {
            tableView.reloadData()
        }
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
        searchBar.tintColor = p.accent
        tableView.separatorColor = p.border
        styleFilterChips()
        if mode == .browse {
            tableView.tableHeaderView = buildBrowseHeader()
        }
        tableView.reloadData()
    }

    private func styleFilterChips() {
        let p = theme.palette
        for (tab, btn) in filterBtns {
            let active = (tab == activeFilter)
            btn.backgroundColor = active ? p.accent : p.surface
            btn.layer.borderColor = (active ? p.accent : p.border).cgColor
            btn.setTitleColor(active ? .white : p.text, for: .normal)
        }
    }

    @objc private func onTapFilter(_ sender: UIButton) {
        guard let tab = FilterTab(rawValue: sender.tag) else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        activeFilter = tab
        UIView.animate(withDuration: 0.18, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.styleFilterChips()
        }, completion: nil)
        sender.zmPopBounce(scale: 1.06)
        updateResultsFooter()
        tableView.reloadData()
    }

    @objc private func onClose() { dismiss(animated: true) }

    private func saveRecentQuery(_ q: String) {
        let t = q.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        recentQueries.removeAll { $0.lowercased() == t.lowercased() }
        recentQueries.insert(t, at: 0)
        if recentQueries.count > 8 { recentQueries = Array(recentQueries.prefix(8)) }
        UserDefaults.standard.set(recentQueries, forKey: "zm_recent_searches")
    }

    @objc private func onClearRecent() {
        recentQueries.removeAll()
        UserDefaults.standard.removeObject(forKey: "zm_recent_searches")
        showBrowseState()
    }

    private func showBrowseState() {
        searchGen += 1
        suggestions = []
        mode = .browse
        filterScroll.isHidden = true
        filterHeightConstraint?.constant = 0
        tableView.reloadData()
        tableView.tableFooterView = UIView()
        tableView.tableHeaderView = buildBrowseHeader()
    }

    // MARK: - Spotify-style 2-column Browse Topics Header

    private func buildBrowseHeader() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let container = UIStackView()
        container.axis = .vertical
        container.spacing = 12
        container.layoutMargins = UIEdgeInsets(top: 10, left: 16, bottom: 14, right: 16)
        container.isLayoutMarginsRelativeArrangement = true

        let heading = UILabel()
        heading.text = "Duyệt theo khu vực & chủ đề"
        heading.textColor = p.text
        heading.font = UIFont.systemFont(ofSize: 18, weight: .bold)
        container.addArrangedSubview(heading)

        var idx = 0
        while idx < topics.count {
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 12
            row.distribution = .fillEqually
            row.addArrangedSubview(makeTopicCard(topics[idx], tag: idx))
            if idx + 1 < topics.count {
                row.addArrangedSubview(makeTopicCard(topics[idx + 1], tag: idx + 1))
            } else {
                row.addArrangedSubview(UIView())
            }
            container.addArrangedSubview(row)
            idx += 2
        }

        let wrap = UIView(frame: CGRect(x: 0, y: 0, width: w, height: 100))
        container.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(container)
        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: wrap.topAnchor),
            container.leadingAnchor.constraint(equalTo: wrap.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: wrap.trailingAnchor),
            container.bottomAnchor.constraint(equalTo: wrap.bottomAnchor)
        ])
        let fit = wrap.systemLayoutSizeFitting(CGSize(width: w, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        wrap.frame = CGRect(x: 0, y: 0, width: w, height: ceil(fit.height))
        return wrap
    }

    private func makeTopicCard(_ item: TopicItem, tag: Int) -> UIButton {
        let card = ZMGradientButton(type: .custom)
        card.translatesAutoresizingMaskIntoConstraints = false
        card.applyStyle(base: item.color, radius: ZM.Radius.m)
        card.heightAnchor.constraint(equalToConstant: 88).isActive = true
        card.tag = tag
        card.addTarget(self, action: #selector(onTapTopic(_:)), for: .touchUpInside)
        card.enableSpringTap()

        // Tilted bottom-right cover art (Spotify Browse signature look!)
        let art = UIImageView()
        art.translatesAutoresizingMaskIntoConstraints = false
        art.contentMode = .scaleAspectFill
        art.clipsToBounds = true
        art.layer.cornerRadius = 6
        art.backgroundColor = UIColor(white: 1.0, alpha: 0.16)
        art.isUserInteractionEnabled = false
        art.transform = CGAffineTransform(rotationAngle: 0.34)
        if let sampleVid = svc.searchIndex.first(where: { item.langCode == "mix" || $0.langCode == item.langCode })?.song.video_id {
            if let cached = svc.cachedThumbnail(videoId: sampleVid) {
                art.image = cached
            } else {
                svc.fetchThumbnail(videoId: sampleVid) { img in art.image = img }
            }
        }
        card.clipView.addSubview(art)

        let tLbl = UILabel()
        tLbl.translatesAutoresizingMaskIntoConstraints = false
        tLbl.text = item.title
        tLbl.textColor = .white
        tLbl.font = UIFont.systemFont(ofSize: 16.5, weight: .bold)
        tLbl.numberOfLines = 2
        tLbl.isUserInteractionEnabled = false
        card.clipView.addSubview(tLbl)

        let sLbl = UILabel()
        sLbl.translatesAutoresizingMaskIntoConstraints = false
        sLbl.text = item.subtitle
        sLbl.textColor = UIColor(white: 1.0, alpha: 0.82)
        sLbl.font = UIFont.systemFont(ofSize: 11.5, weight: .medium)
        sLbl.numberOfLines = 1
        sLbl.isUserInteractionEnabled = false
        card.clipView.addSubview(sLbl)

        NSLayoutConstraint.activate([
            tLbl.topAnchor.constraint(equalTo: card.clipView.topAnchor, constant: 12),
            tLbl.leadingAnchor.constraint(equalTo: card.clipView.leadingAnchor, constant: 12),
            tLbl.trailingAnchor.constraint(lessThanOrEqualTo: card.clipView.trailingAnchor, constant: -52),

            sLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 2),
            sLbl.leadingAnchor.constraint(equalTo: card.clipView.leadingAnchor, constant: 12),

            art.widthAnchor.constraint(equalToConstant: 58),
            art.heightAnchor.constraint(equalToConstant: 58),
            art.trailingAnchor.constraint(equalTo: card.clipView.trailingAnchor, constant: 8),
            art.bottomAnchor.constraint(equalTo: card.clipView.bottomAnchor, constant: 6)
        ])
        return card
    }

    @objc private func onTapTopic(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < topics.count else { return }
        let topic = topics[sender.tag]
        let hub = CategoryHubViewController(langCode: topic.langCode, title: topic.title, accentColor: topic.color)
        hub.onOpenNowPlaying = { [weak self] in
            guard let self = self else { return }
            if self.asTabRoot { self.onSelectSong?() }
            else { self.dismiss(animated: true) { self.onSelectSong?() } }
        }
        navigationController?.pushViewController(hub, animated: true)
    }

    // MARK: - Predictive suggestions (fast plain text)

    private func updateSuggestions(for raw: String) {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty {
            showBrowseState()
            return
        }
        let norm = TextNorm.normalize(q)
        guard !norm.isEmpty else {
            showBrowseState()
            return
        }
        // Reload IMMEDIATELY after clearing so UITableView never indexes into stale rows on header swap!
        let prevMode = mode
        mode = .suggestions
        if prevMode != .suggestions {
            suggestions = [q]
            filterScroll.isHidden = true
            filterHeightConstraint?.constant = 0
            tableView.reloadData()
            tableView.tableHeaderView = nil
            tableView.tableFooterView = UIView()
        }

        let artists = svc.cachedArtists
        let albums = svc.cachedAlbums
        let entries = svc.searchIndex
        searchGen += 1
        let gen = searchGen
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            var seen = Set<String>()
            var out: [String] = []
            func push(_ s: String) {
                let k = s.lowercased()
                if seen.contains(k) || s.isEmpty { return }
                seen.insert(k)
                out.append(s)
            }
            push(q)
            for a in artists where a.normKey.contains(norm) {
                push(a.name)
                if out.count >= 6 { break }
            }
            for alb in albums where alb.normKey.contains(norm) {
                push(alb.name)
                if out.count >= 9 { break }
            }
            for e in entries where e.normTitle.contains(norm) {
                push(e.song.displayTitle)
                if out.count >= 12 { break }
            }
            DispatchQueue.main.async {
                guard let self = self, self.mode == .suggestions, self.searchGen == gen else { return }
                self.suggestions = out
                self.tableView.reloadData()
            }
        }
    }

    // MARK: - Full grouped search + ranked Top Result + "Có thể bạn sẽ thích"

    private func commitSearch(_ raw: String) {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        searchBar.text = q
        searchBar.resignFirstResponder()
        guard !q.isEmpty else {
            showBrowseState()
            return
        }
        saveRecentQuery(q)
        searchGen += 1
        let gen = searchGen
        topResult = nil
        songHits = []
        albumHits = []
        artistHits = []
        relatedAlbums = []
        mode = .results
        activeFilter = .all
        filterScroll.isHidden = false
        filterHeightConstraint?.constant = 36
        styleFilterChips()
        tableView.reloadData()
        tableView.tableHeaderView = nil
        tableView.tableFooterView = UIView()

        let norm = TextNorm.normalize(q)
        let entries = svc.searchIndex
        let albums = svc.cachedAlbums
        let artists = svc.cachedArtists

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let sHits = entries.filter { $0.normAll.contains(norm) }
                .sorted { a, b in
                    let sa = (a.normTitle == norm ? 100 : (a.normTitle.hasPrefix(norm) ? 60 : (a.normTitle.contains(norm) ? 40 : 10)))
                    let sb = (b.normTitle == norm ? 100 : (b.normTitle.hasPrefix(norm) ? 60 : (b.normTitle.contains(norm) ? 40 : 10)))
                    return sa > sb
                }
                .prefix(80)
                .map { $0.song }
            let albHits = albums.filter { $0.normKey.contains(norm) }.prefix(8).map { ($0.name, $0.artist, $0.representativeId, $0.songs) }
            let artHits = artists.filter { $0.normKey.contains(norm) }.prefix(8).map { ($0.name, $0.representativeId, $0.songs) }

            // Compute ranked Top Result (Apple Music / Spotify style!)
            var bestScore = -1
            var best: TopResult?
            if let firstArt = artHits.first {
                let n = TextNorm.normalize(firstArt.0)
                let sc = n == norm ? 120 : (n.hasPrefix(norm) ? 88 : 55) + min(15, firstArt.2.count)
                if sc > bestScore { bestScore = sc; best = .artist(name: firstArt.0, representativeId: firstArt.1, songs: firstArt.2) }
            }
            if let firstAlb = albHits.first {
                let n = TextNorm.normalize(firstAlb.0)
                let sc = n == norm ? 122 : (n.hasPrefix(norm) ? 86 : 52) + min(10, firstAlb.3.count)
                if sc > bestScore { bestScore = sc; best = .album(name: firstAlb.0, artist: firstAlb.1, representativeId: firstAlb.2, songs: firstAlb.3) }
            }
            if let firstSong = sHits.first {
                let n = TextNorm.normalize(firstSong.displayTitle)
                let sc = n == norm ? 125 : (n.hasPrefix(norm) ? 90 : 50)
                if sc > bestScore { bestScore = sc; best = .song(firstSong) }
            }

            let related: [(name: String, artist: String, representativeId: String, songs: [SongSummary])]
            if let alb = albHits.first {
                related = self.svc.relatedAlbums(forAlbumName: alb.0, artist: alb.1, songs: alb.3, limit: 8)
            } else if let art = artHits.first {
                related = self.svc.relatedAlbums(forAlbumName: "", artist: art.0, songs: art.2, limit: 8)
            } else if let song = sHits.first {
                related = self.svc.relatedAlbums(forAlbumName: song.displayAlbum, artist: song.displayArtist, songs: [song], limit: 8)
            } else {
                related = []
            }

            DispatchQueue.main.async {
                guard self.mode == .results, self.searchGen == gen else { return }
                self.topResult = best
                self.songHits = sHits
                self.albumHits = albHits
                self.artistHits = artHits
                self.relatedAlbums = related
                self.updateResultsFooter()
                self.tableView.reloadData()
            }
        }
    }

    private func updateResultsFooter() {
        let hasVisibleResults = (0...3).contains { showSection($0) }
        if hasVisibleResults {
            tableView.tableFooterView = relatedAlbums.isEmpty ? UIView() : buildMaybeYouLikeFooter()
            return
        }
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let wrap = UIView(frame: CGRect(x: 0, y: 0, width: w, height: 156))
        wrap.backgroundColor = .clear

        let emptyIcon = UIImageView(image: TabIcons.search())
        emptyIcon.tintColor = p.subText.withAlphaComponent(0.7)
        emptyIcon.contentMode = .scaleAspectFit
        emptyIcon.widthAnchor.constraint(equalToConstant: 28).isActive = true
        emptyIcon.heightAnchor.constraint(equalToConstant: 28).isActive = true

        let tLbl = UILabel()
        tLbl.text = "Không tìm thấy kết quả phù hợp"
        tLbl.textColor = p.text
        tLbl.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
        tLbl.textAlignment = .center

        let sLbl = UILabel()
        sLbl.text = "Thử tìm với từ khóa khác hoặc chuyển sang tab \"Tất cả\"."
        sLbl.textColor = p.subText
        sLbl.font = UIFont.systemFont(ofSize: 13.5)
        sLbl.textAlignment = .center
        sLbl.numberOfLines = 0

        let stack = UIStackView(arrangedSubviews: [emptyIcon, tLbl, sLbl])
        stack.setCustomSpacing(10, after: emptyIcon)
        stack.axis = .vertical
        stack.spacing = 6
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: wrap.topAnchor, constant: 34),
            stack.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -28),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: wrap.bottomAnchor, constant: -16)
        ])

        if relatedAlbums.isEmpty {
            tableView.tableFooterView = wrap
            return
        }
        let recFooter = buildMaybeYouLikeFooter()
        let combined = UIView(frame: CGRect(x: 0, y: 0, width: w, height: wrap.bounds.height + recFooter.bounds.height))
        combined.addSubview(wrap)
        recFooter.frame = CGRect(x: 0, y: wrap.bounds.height, width: w, height: recFooter.bounds.height)
        combined.addSubview(recFooter)
        tableView.tableFooterView = combined
    }

    private func buildMaybeYouLikeFooter() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let footer = UIView(frame: CGRect(x: 0, y: 0, width: w, height: 236))
        footer.backgroundColor = .clear

        let sep = UIView()
        sep.translatesAutoresizingMaskIntoConstraints = false
        sep.backgroundColor = p.border
        footer.addSubview(sep)

        let titleLbl = UILabel()
        titleLbl.translatesAutoresizingMaskIntoConstraints = false
        titleLbl.text = "Có thể bạn sẽ thích"
        titleLbl.textColor = p.text
        titleLbl.font = UIFont.systemFont(ofSize: 19, weight: .bold)
        footer.addSubview(titleLbl)

        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInset = UIEdgeInsets(top: 0, left: 16, bottom: 0, right: 16)
        footer.addSubview(scroll)

        let stack = UIStackView()
        stack.axis = .horizontal
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)

        for (idx, alb) in relatedAlbums.enumerated() {
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.widthAnchor.constraint(equalToConstant: 120).isActive = true
            card.heightAnchor.constraint(equalToConstant: 164).isActive = true
            card.tag = idx
            card.addTarget(self, action: #selector(onTapRelatedAlbum(_:)), for: .touchUpInside)
            card.enableSpringTap()

            let iv = UIImageView()
            iv.translatesAutoresizingMaskIntoConstraints = false
            iv.backgroundColor = p.surface
            iv.layer.cornerRadius = 7
            iv.clipsToBounds = true
            iv.contentMode = .scaleAspectFill
            iv.isUserInteractionEnabled = false
            if let cached = svc.cachedThumbnail(videoId: alb.representativeId) {
                iv.image = cached
            } else {
                svc.fetchThumbnail(videoId: alb.representativeId) { img in iv.image = img }
            }

            let nLbl = UILabel()
            nLbl.translatesAutoresizingMaskIntoConstraints = false
            nLbl.text = alb.name
            nLbl.textColor = p.text
            nLbl.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
            nLbl.numberOfLines = 1
            nLbl.isUserInteractionEnabled = false

            let aLbl = UILabel()
            aLbl.translatesAutoresizingMaskIntoConstraints = false
            aLbl.text = alb.artist
            aLbl.textColor = p.subText
            aLbl.font = UIFont.systemFont(ofSize: 11.5)
            aLbl.numberOfLines = 1
            aLbl.isUserInteractionEnabled = false

            card.addSubview(iv)
            card.addSubview(nLbl)
            card.addSubview(aLbl)
            NSLayoutConstraint.activate([
                iv.topAnchor.constraint(equalTo: card.topAnchor),
                iv.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                iv.trailingAnchor.constraint(equalTo: card.trailingAnchor),
                iv.heightAnchor.constraint(equalToConstant: 120),
                nLbl.topAnchor.constraint(equalTo: iv.bottomAnchor, constant: 6),
                nLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                nLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor),
                aLbl.topAnchor.constraint(equalTo: nLbl.bottomAnchor, constant: 1),
                aLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                aLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor)
            ])
            stack.addArrangedSubview(card)
        }

        NSLayoutConstraint.activate([
            sep.topAnchor.constraint(equalTo: footer.topAnchor, constant: 12),
            sep.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 16),
            sep.trailingAnchor.constraint(equalTo: footer.trailingAnchor),
            sep.heightAnchor.constraint(equalToConstant: 0.5),
            titleLbl.topAnchor.constraint(equalTo: sep.bottomAnchor, constant: 14),
            titleLbl.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 16),
            scroll.topAnchor.constraint(equalTo: titleLbl.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: footer.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: footer.trailingAnchor),
            scroll.heightAnchor.constraint(equalToConstant: 166),
            stack.topAnchor.constraint(equalTo: scroll.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
            stack.heightAnchor.constraint(equalTo: scroll.heightAnchor)
        ])
        return footer
    }

    @objc private func onTapRelatedAlbum(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < relatedAlbums.count else { return }
        let alb = relatedAlbums[sender.tag]
        openAlbum(name: alb.name, artist: alb.artist, repId: alb.representativeId, songs: alb.songs)
    }

    private func openAlbum(name: String, artist: String, repId: String, songs: [SongSummary]) {
        let vc = MediaDetailViewController(kind: .album, title: name, subtitle: artist, representativeId: repId, songs: songs)
        vc.onOpenNowPlaying = { [weak self] in
            guard let self = self else { return }
            if self.asTabRoot { self.onSelectSong?() }
            else { self.dismiss(animated: true) { self.onSelectSong?() } }
        }
        navigationController?.pushViewController(vc, animated: true)
    }

    private func openArtist(name: String, repId: String, songs: [SongSummary]) {
        let vc = MediaDetailViewController(kind: .artist, title: name, subtitle: "\(songs.count) bài hát", representativeId: repId, songs: songs)
        vc.onOpenNowPlaying = { [weak self] in
            guard let self = self else { return }
            if self.asTabRoot { self.onSelectSong?() }
            else { self.dismiss(animated: true) { self.onSelectSong?() } }
        }
        navigationController?.pushViewController(vc, animated: true)
    }

    // MARK: - UISearchBarDelegate

    func searchBarTextDidBeginEditing(_ searchBar: UISearchBar) {
        searchBar.setShowsCancelButton(true, animated: true)
    }

    func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
        searchBar.text = ""
        searchBar.setShowsCancelButton(false, animated: true)
        searchBar.resignFirstResponder()
        showBrowseState()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        suggestWorkItem?.cancel()
        if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            showBrowseState()
            return
        }
        let work = DispatchWorkItem { [weak self] in
            self?.updateSuggestions(for: searchText)
        }
        suggestWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: work)
    }

    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
        suggestWorkItem?.cancel()
        searchBar.setShowsCancelButton(false, animated: true)
        commitSearch(searchBar.text ?? "")
    }

    // MARK: - UITableViewDataSource / Delegate
    // Results sections: 0 = Top Result, 1 = Album, 2 = Artist, 3 = Songs

    func numberOfSections(in tableView: UITableView) -> Int {
        if mode == .browse || mode == .suggestions { return 1 }
        return 4
    }

    private func showSection(_ section: Int) -> Bool {
        if mode != .results { return true }
        switch (activeFilter, section) {
        case (.all, 0): return topResult != nil
        case (.all, 1): return !albumHits.isEmpty
        case (.all, 2): return !artistHits.isEmpty
        case (.all, 3): return !songHits.isEmpty
        case (.albums, 1): return !albumHits.isEmpty
        case (.artists, 2): return !artistHits.isEmpty
        case (.songs, 3): return !songHits.isEmpty
        default: return false
        }
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        if mode == .browse { return recentQueries.isEmpty ? 0 : 34 }
        if mode == .suggestions { return 0 }
        return showSection(section) ? 34 : 0
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        let p = theme.palette
        if mode == .browse {
            guard !recentQueries.isEmpty else { return nil }
            let box = UIView()
            box.backgroundColor = p.bg
            let lbl = UILabel()
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.text = "Tìm kiếm gần đây"
            lbl.textColor = p.text
            lbl.font = UIFont.systemFont(ofSize: 15, weight: .bold)
            let clr = UIButton(type: .system)
            clr.translatesAutoresizingMaskIntoConstraints = false
            clr.setTitle("Xóa", for: .normal)
            clr.setTitleColor(p.accent, for: .normal)
            clr.titleLabel?.font = UIFont.systemFont(ofSize: 14)
            clr.addTarget(self, action: #selector(onClearRecent), for: .touchUpInside)
            box.addSubview(lbl)
            box.addSubview(clr)
            NSLayoutConstraint.activate([
                lbl.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 16),
                lbl.centerYAnchor.constraint(equalTo: box.centerYAnchor),
                clr.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -16),
                clr.centerYAnchor.constraint(equalTo: box.centerYAnchor)
            ])
            return box
        }
        guard mode == .results, showSection(section) else { return nil }
        switch section {
        case 0: return makeThemedSectionHeader(title: "Kết quả hàng đầu", palette: p)
        case 1: return makeThemedSectionHeader(title: "Album", palette: p, rightText: "\(albumHits.count)")
        case 2: return makeThemedSectionHeader(title: "Nghệ sĩ", palette: p, rightText: "\(artistHits.count)")
        default: return makeThemedSectionHeader(title: "Bài hát", palette: p, rightText: "\(songHits.count)")
        }
    }

    func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat {
        if mode == .browse || mode == .suggestions { return 46 }
        if indexPath.section == 0 { return 90 }
        return 58
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if mode == .browse { return recentQueries.count }
        if mode == .suggestions { return suggestions.count }
        if !showSection(section) { return 0 }
        switch section {
        case 0: return 1
        case 1: return albumHits.count
        case 2: return artistHits.count
        default: return songHits.count
        }
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        if mode == .browse {
            let cell = tableView.dequeueReusableCell(withIdentifier: "RecentCell") ?? UITableViewCell(style: .default, reuseIdentifier: "RecentCell")
            cell.backgroundColor = .clear
            guard indexPath.row < recentQueries.count else { return cell }
            cell.imageView?.image = TabIcons.search()
            cell.imageView?.tintColor = p.subText
            cell.textLabel?.text = recentQueries[indexPath.row]
            cell.textLabel?.textColor = p.text
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15.5)
            cell.accessoryType = .disclosureIndicator
            return cell
        }
        if mode == .suggestions {
            let cell = tableView.dequeueReusableCell(withIdentifier: "SugCell") ?? UITableViewCell(style: .default, reuseIdentifier: "SugCell")
            cell.backgroundColor = .clear
            guard indexPath.row < suggestions.count else { return cell }
            cell.imageView?.image = TabIcons.search()
            cell.imageView?.tintColor = p.subText
            let text = suggestions[indexPath.row]
            cell.textLabel?.font = UIFont.systemFont(ofSize: 16)
            let q = (searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty, let range = text.range(of: q, options: .caseInsensitive) {
                let attr = NSMutableAttributedString(string: text, attributes: [.foregroundColor: p.subText])
                attr.addAttributes([.foregroundColor: p.text, .font: UIFont.systemFont(ofSize: 16, weight: .semibold)], range: NSRange(range, in: text))
                cell.textLabel?.attributedText = attr
            } else {
                cell.textLabel?.attributedText = nil
                cell.textLabel?.text = text
                cell.textLabel?.textColor = p.text
            }
            return cell
        }

        // Section 0: Top Result Hero Card (Apple Music / Spotify style)
        if indexPath.section == 0, let top = topResult {
            let cell = UITableViewCell(style: .default, reuseIdentifier: nil)
            cell.backgroundColor = .clear
            cell.selectionStyle = .none

            let card = UIView()
            card.translatesAutoresizingMaskIntoConstraints = false
            card.backgroundColor = p.surface
            card.layer.cornerRadius = 12
            card.layer.borderWidth = 0.5
            card.layer.borderColor = p.border.cgColor
            cell.contentView.addSubview(card)

            let iv = UIImageView()
            iv.translatesAutoresizingMaskIntoConstraints = false
            iv.contentMode = .scaleAspectFill
            iv.clipsToBounds = true
            iv.backgroundColor = p.border

            let titleLbl = UILabel()
            titleLbl.font = UIFont.systemFont(ofSize: 18, weight: .bold)
            titleLbl.textColor = p.text
            titleLbl.numberOfLines = 1

            let badgeLbl = UILabel()
            badgeLbl.font = UIFont.systemFont(ofSize: 13, weight: .medium)
            badgeLbl.textColor = p.subText
            badgeLbl.numberOfLines = 1

            let vid: String
            var artistLookupName: String? = nil
            switch top {
            case .song(let s):
                vid = s.video_id
                iv.layer.cornerRadius = 8
                titleLbl.text = s.displayTitle
                badgeLbl.text = "Bài hát · \(s.displayArtist)"
            case .artist(let name, let repId, let items):
                vid = repId
                artistLookupName = name
                iv.layer.cornerRadius = 31
                titleLbl.text = name
                badgeLbl.text = "Nghệ sĩ · \(items.count) bài hát"
            case .album(let name, let artist, let repId, let items):
                vid = repId
                iv.layer.cornerRadius = 8
                titleLbl.text = name
                badgeLbl.text = "Album · \(artist) · \(items.count) bài"
            }

            if let aname = artistLookupName {
                if let avatar = svc.cachedArtistAvatar(artistName: aname) {
                    iv.image = avatar
                } else {
                    if let placeholder = svc.cachedThumbnail(videoId: vid) { iv.image = placeholder }
                    svc.fetchArtistAvatar(artistName: aname, fallbackVideoId: vid) { [weak iv] img in
                        if let img = img { iv?.image = img }
                    }
                }
            } else if let cached = svc.cachedThumbnail(videoId: vid) {
                iv.image = cached
            } else {
                svc.fetchThumbnail(videoId: vid) { img in iv.image = img }
            }

            let textCol = UIStackView(arrangedSubviews: [titleLbl, badgeLbl])
            textCol.axis = .vertical
            textCol.spacing = 3

            let chev = UILabel()
            chev.text = "›"
            chev.textColor = p.subText
            chev.font = UIFont.systemFont(ofSize: 22, weight: .light)
            chev.setContentHuggingPriority(.required, for: .horizontal)

            let row = UIStackView(arrangedSubviews: [iv, textCol, chev])
            row.axis = .horizontal
            row.alignment = .center
            row.spacing = 14
            row.translatesAutoresizingMaskIntoConstraints = false
            card.addSubview(row)

            NSLayoutConstraint.activate([
                card.topAnchor.constraint(equalTo: cell.contentView.topAnchor, constant: 6),
                card.bottomAnchor.constraint(equalTo: cell.contentView.bottomAnchor, constant: -6),
                card.leadingAnchor.constraint(equalTo: cell.contentView.leadingAnchor, constant: 16),
                card.trailingAnchor.constraint(equalTo: cell.contentView.trailingAnchor, constant: -16),

                iv.widthAnchor.constraint(equalToConstant: 62),
                iv.heightAnchor.constraint(equalToConstant: 62),

                row.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                row.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
                row.centerYAnchor.constraint(equalTo: card.centerYAnchor)
            ])
            return cell
        }

        if indexPath.section == 1 {
            guard indexPath.row < albumHits.count else { return UITableViewCell() }
            let alb = albumHits[indexPath.row]
            let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as! ArtworkSongCell
            let rep = alb.songs[0]
            cell.configure(song: SongSummary(video_id: alb.representativeId, title: alb.name, artist: "Album · \(alb.artist)", album: "\(alb.songs.count) bài", duration: nil, category: rep.category, updated_at: nil), palette: p, isCurrent: false, isCached: false, showArtwork: true)
            cell.moreBtn.isHidden = true
            return cell
        }
        if indexPath.section == 2 {
            guard indexPath.row < artistHits.count else { return UITableViewCell() }
            let art = artistHits[indexPath.row]
            let cell = tableView.dequeueReusableCell(withIdentifier: ArtistRowCell.reuseId) as? ArtistRowCell ?? ArtistRowCell(style: .default, reuseIdentifier: ArtistRowCell.reuseId)
            cell.configure(name: art.name, count: art.songs.count, repId: art.representativeId, palette: p)
            return cell
        }
        guard indexPath.row < songHits.count else { return UITableViewCell() }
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
        if mode == .browse {
            guard indexPath.row < recentQueries.count else { return }
            searchBar.setShowsCancelButton(false, animated: true)
            commitSearch(recentQueries[indexPath.row])
            return
        }
        if mode == .suggestions {
            guard indexPath.row < suggestions.count else { return }
            searchBar.setShowsCancelButton(false, animated: true)
            commitSearch(suggestions[indexPath.row])
            return
        }
        if indexPath.section == 0, let top = topResult {
            switch top {
            case .song(let s):
                svc.loadAndPlay(videoId: s.video_id)
                if asTabRoot { onSelectSong?() }
                else { dismiss(animated: true) { [weak self] in self?.onSelectSong?() } }
            case .artist(let name, let repId, let items):
                openArtist(name: name, repId: repId, songs: items)
            case .album(let name, let artist, let repId, let items):
                openAlbum(name: name, artist: artist, repId: repId, songs: items)
            }
            return
        }
        if indexPath.section == 1 {
            guard indexPath.row < albumHits.count else { return }
            let alb = albumHits[indexPath.row]
            openAlbum(name: alb.name, artist: alb.artist, repId: alb.representativeId, songs: alb.songs)
            return
        }
        if indexPath.section == 2 {
            guard indexPath.row < artistHits.count else { return }
            let art = artistHits[indexPath.row]
            openArtist(name: art.name, repId: art.representativeId, songs: art.songs)
            return
        }
        guard indexPath.row < songHits.count else { return }
        let s = songHits[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        if asTabRoot { onSelectSong?() }
        else { dismiss(animated: true) { [weak self] in self?.onSelectSong?() } }
    }

    func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard mode == .results && indexPath.section == 3 && indexPath.row < songHits.count else { return nil }
        let s = songHits[indexPath.row]
        let act = UIContextualAction(style: .normal, title: "Thêm chờ") { [weak self] _, _, done in
            self?.svc.addToQueue(s, playNext: false)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            done(true)
        }
        act.backgroundColor = theme.palette.accent
        let cfg = UISwipeActionsConfiguration(actions: [act])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }

    func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard mode == .results && indexPath.section == 3 && indexPath.row < songHits.count else { return nil }
        let s = songHits[indexPath.row]
        let isCached = cache.isCached(videoId: s.video_id)
        let act = UIContextualAction(style: .destructive, title: isCached ? "Xóa tải" : "Ẩn") { [weak self] _, _, done in
            guard let self = self else { done(false); return }
            if isCached {
                self.cache.removeCached(videoId: s.video_id)
                tableView.reloadRows(at: [indexPath], with: .fade)
            } else {
                self.svc.toggleDislike(s.video_id)
            }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            done(true)
        }
        let cfg = UISwipeActionsConfiguration(actions: [act])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }
}

/// Shared Apple Music iOS 12 styled action sheet for any song (supports both `...` tap and long-press).
func presentSongActionSheet(from vc: UIViewController, song: SongSummary) {
    let sheet = AppleMusicActionSheetViewController(song: song, presenter: vc)
    vc.present(sheet, animated: false)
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
