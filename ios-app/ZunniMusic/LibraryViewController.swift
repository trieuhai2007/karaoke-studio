import UIKit

final class LibraryViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let searchBar = UISearchBar()
    private let chipScroll = UIScrollView()
    private let summaryLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let refresher = UIRefreshControl()

    private let categories: [(key: String, label: String)] = [
        ("playable", "Sẵn sàng"),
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
    private var searchText = ""
    private var filtered: [SongSummary] = []

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        searchBar.delegate = self
        searchBar.placeholder = "Tìm bài hát, ca sĩ..."
        searchBar.searchBarStyle = .minimal
        searchBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(searchBar)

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
            b.contentEdgeInsets = UIEdgeInsets(top: 5, left: 11, bottom: 5, right: 11)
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
        tableView.keyboardDismissMode = .onDrag
        tableView.refreshControl = refresher
        refresher.addTarget(self, action: #selector(onRefresh), for: .valueChanged)
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            searchBar.topAnchor.constraint(equalTo: guide.topAnchor, constant: 4),
            searchBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 8),
            searchBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -8),

            chipScroll.topAnchor.constraint(equalTo: searchBar.bottomAnchor, constant: 4),
            chipScroll.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
            chipScroll.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
            chipScroll.heightAnchor.constraint(equalToConstant: 32),

            chipStack.topAnchor.constraint(equalTo: chipScroll.topAnchor),
            chipStack.bottomAnchor.constraint(equalTo: chipScroll.bottomAnchor),
            chipStack.leadingAnchor.constraint(equalTo: chipScroll.leadingAnchor),
            chipStack.trailingAnchor.constraint(equalTo: chipScroll.trailingAnchor),

            summaryLabel.topAnchor.constraint(equalTo: chipScroll.bottomAnchor, constant: 6),
            summaryLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 14),
            summaryLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),

            tableView.topAnchor.constraint(equalTo: summaryLabel.bottomAnchor, constant: 4),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmLibraryUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onSongChanged), name: .zmSongChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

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
        searchBar.barStyle = p.isDark ? .black : .default
        summaryLabel.textColor = p.subText
        tableView.separatorColor = p.border
        refresher.tintColor = p.text
        setNeedsStatusBarAppearanceUpdate()
        syncChips()
        tableView.reloadData()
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
        let qNorm = TextNorm.normalize(searchText)
        filtered = svc.library.filter { s in
            if activeCat == "playable" && !svc.isAvailable(s.video_id) { return false }
            if activeCat == "cached" && !cache.isCached(videoId: s.video_id) { return false }
            if activeCat == "fav" && !svc.isFavorite(s.video_id) { return false }
            if activeCat != "all" && activeCat != "playable" && activeCat != "cached" && activeCat != "fav" {
                if s.langCode != activeCat { return false }
            }
            if !qNorm.isEmpty && !s.normalizedSearch.contains(qNorm) { return false }
            return true
        }
        summaryLabel.text = "\(filtered.count) bài hát"
        tableView.reloadData()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        self.searchText = searchText
        applyFilter()
    }

    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
        searchBar.resignFirstResponder()
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return filtered.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let id = "SongCell"
        let cell = tableView.dequeueReusableCell(withIdentifier: id) ?? UITableViewCell(style: .subtitle, reuseIdentifier: id)
        let s = filtered[indexPath.row]
        let isPlaying = (svc.currentSong?.video_id == s.video_id)
        let ready = svc.isAvailable(s.video_id)
        let cached = cache.isCached(videoId: s.video_id)

        cell.backgroundColor = isPlaying ? p.lyricActiveBg : .clear
        cell.textLabel?.text = (cached ? "● " : "") + s.displayTitle
        cell.textLabel?.textColor = ready ? p.text : p.subText.withAlphaComponent(0.5)
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: isPlaying ? .bold : .semibold)
        cell.detailTextLabel?.text = s.displayArtist
        cell.detailTextLabel?.textColor = ready ? p.subText : p.subText.withAlphaComponent(0.4)
        cell.detailTextLabel?.font = UIFont.systemFont(ofSize: 12)
        cell.accessoryType = svc.isFavorite(s.video_id) ? .checkmark : .none
        cell.tintColor = p.accent
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let s = filtered[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        tabBarController?.selectedIndex = 0
    }
}
