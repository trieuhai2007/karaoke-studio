import UIKit

/// Authentic Apple Music (iOS 12) 2-phase Search:
/// - While typing: ultra-fast plain-text predictive suggestions (pre-normalized cache, 60ms debounce, zero lag!)
/// - On Enter ("Tìm") or suggestion tap: full grouped Album / Artist / Song results with rounded artwork!
final class SearchViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let searchBar = UISearchBar()
    private let titleLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)

    private var showingSuggestions = true
    private var suggestions: [String] = []
    private var recentQueries: [String] = []
    private var suggestWorkItem: DispatchWorkItem?
    private var searchGen: Int = 0

    private var songHits: [SongSummary] = []
    private var albumHits: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var artistHits: [(name: String, representativeId: String, songs: [SongSummary])] = []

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

        tableView.backgroundColor = .clear
        tableView.keyboardDismissMode = .onDrag
        tableView.dataSource = self
        tableView.delegate = self
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 86, right: 0)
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
        NotificationCenter.default.addObserver(self, selector: #selector(onCatalogUpdated), name: .zmCacheUpdated, object: nil)
        applyTheme()
        showRecentState()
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

    @objc private func onCatalogUpdated() {
        if !showingSuggestions {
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
        tableView.reloadData()
    }

    @objc private func onClose() { dismiss(animated: true) }

    private func saveRecentQuery(_ q: String) {
        let t = q.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        recentQueries.removeAll { $0.lowercased() == t.lowercased() }
        recentQueries.insert(t, at: 0)
        if recentQueries.count > 10 { recentQueries = Array(recentQueries.prefix(10)) }
        UserDefaults.standard.set(recentQueries, forKey: "zm_recent_searches")
    }

    @objc private func onClearRecent() {
        recentQueries.removeAll()
        UserDefaults.standard.removeObject(forKey: "zm_recent_searches")
        showRecentState()
    }

    private func showRecentState() {
        showingSuggestions = true
        suggestions = recentQueries
        tableView.reloadData()
    }

    /// Ultra-fast predictive suggestions while typing (uses pre-normalized index, < 1ms, NO artwork churn!)
    private func updateSuggestions(for raw: String) {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty {
            showRecentState()
            return
        }
        let norm = TextNorm.normalize(q)
        guard !norm.isEmpty else {
            showRecentState()
            return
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
            // Prioritize exact query first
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
                guard let self = self, self.showingSuggestions, self.searchGen == gen else { return }
                self.suggestions = out
                self.tableView.reloadData()
            }
        }
    }

    /// Full grouped search executed ONLY when user taps "Tìm" / Enter or picks a suggestion.
    private func commitSearch(_ raw: String) {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        searchBar.text = q
        searchBar.resignFirstResponder()
        guard !q.isEmpty else {
            showRecentState()
            return
        }
        saveRecentQuery(q)
        showingSuggestions = false
        let norm = TextNorm.normalize(q)

        let entries = svc.searchIndex
        let albums = svc.cachedAlbums
        let artists = svc.cachedArtists
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let sHits = entries.filter { $0.normAll.contains(norm) }.prefix(80).map { $0.song }
            let albHits = albums.filter { $0.normKey.contains(norm) }.prefix(6).map { ($0.name, $0.artist, $0.representativeId, $0.songs) }
            let artHits = artists.filter { $0.normKey.contains(norm) }.prefix(6).map { ($0.name, $0.representativeId, $0.songs) }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.songHits = sHits
                self.albumHits = albHits
                self.artistHits = artHits
                self.tableView.reloadData()
            }
        }
    }

    // MARK: - UISearchBarDelegate

    func searchBarTextDidBeginEditing(_ searchBar: UISearchBar) {
        searchBar.setShowsCancelButton(true, animated: true)
    }

    func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
        searchBar.text = ""
        searchBar.setShowsCancelButton(false, animated: true)
        searchBar.resignFirstResponder()
        showRecentState()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        showingSuggestions = true
        suggestWorkItem?.cancel()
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

    func numberOfSections(in tableView: UITableView) -> Int {
        return showingSuggestions ? 1 : 3
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        if showingSuggestions {
            let isEmptyQuery = (searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            return (isEmptyQuery && !recentQueries.isEmpty) ? 34 : 0
        }
        if section == 0 && albumHits.isEmpty { return 0 }
        if section == 1 && artistHits.isEmpty { return 0 }
        if section == 2 && songHits.isEmpty { return 0 }
        return 34
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        let p = theme.palette
        if showingSuggestions {
            let isEmptyQuery = (searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            guard isEmptyQuery && !recentQueries.isEmpty else { return nil }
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
            clr.titleLabel?.font = UIFont.systemFont(ofSize: 14, weight: .regular)
            clr.addTarget(self, action: #selector(onClearRecent), for: .touchUpInside)
            box.addSubview(lbl)
            box.addSubview(clr)
            NSLayoutConstraint.activate([
                lbl.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 20),
                lbl.centerYAnchor.constraint(equalTo: box.centerYAnchor),
                clr.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -20),
                clr.centerYAnchor.constraint(equalTo: box.centerYAnchor)
            ])
            return box
        }
        if section == 0 && !albumHits.isEmpty {
            return makeThemedSectionHeader(title: "Album", palette: p, rightText: "\(albumHits.count)")
        }
        if section == 1 && !artistHits.isEmpty {
            return makeThemedSectionHeader(title: "Nghệ sĩ", palette: p, rightText: "\(artistHits.count)")
        }
        if section == 2 && !songHits.isEmpty {
            return makeThemedSectionHeader(title: "Bài hát", palette: p, rightText: "\(songHits.count)")
        }
        return nil
    }

    func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat {
        return showingSuggestions ? 46 : 58
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if showingSuggestions { return suggestions.count }
        if section == 0 { return albumHits.count }
        if section == 1 { return artistHits.count }
        return songHits.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        if showingSuggestions {
            let cell = tableView.dequeueReusableCell(withIdentifier: "SugCell") ?? UITableViewCell(style: .default, reuseIdentifier: "SugCell")
            cell.backgroundColor = .clear
            cell.imageView?.image = TabIcons.search()
            cell.imageView?.tintColor = p.subText
            let text = suggestions[indexPath.row]
            cell.textLabel?.font = UIFont.systemFont(ofSize: 16, weight: .regular)
            let q = (searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty, let range = text.range(of: q, options: .caseInsensitive) {
                let attr = NSMutableAttributedString(string: text, attributes: [.foregroundColor: p.subText])
                let nsRange = NSRange(range, in: text)
                attr.addAttributes([.foregroundColor: p.text, .font: UIFont.systemFont(ofSize: 16, weight: .semibold)], range: nsRange)
                cell.textLabel?.attributedText = attr
            } else {
                cell.textLabel?.attributedText = nil
                cell.textLabel?.text = text
                cell.textLabel?.textColor = p.text
            }
            return cell
        }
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
        if showingSuggestions {
            let term = suggestions[indexPath.row]
            searchBar.setShowsCancelButton(false, animated: true)
            commitSearch(term)
            return
        }
        if indexPath.section == 0 {
            let alb = albumHits[indexPath.row]
            let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
            vc.onOpenNowPlaying = { [weak self] in
                guard let self = self else { return }
                if self.asTabRoot { self.onSelectSong?() }
                else { self.dismiss(animated: true) { self.onSelectSong?() } }
            }
            navigationController?.pushViewController(vc, animated: true)
            return
        }
        if indexPath.section == 1 {
            let art = artistHits[indexPath.row]
            let vc = MediaDetailViewController(kind: .artist, title: art.name, subtitle: "\(art.songs.count) bài hát", representativeId: art.representativeId, songs: art.songs)
            vc.onOpenNowPlaying = { [weak self] in
                guard let self = self else { return }
                if self.asTabRoot { self.onSelectSong?() }
                else { self.dismiss(animated: true) { self.onSelectSong?() } }
            }
            navigationController?.pushViewController(vc, animated: true)
            return
        }
        let s = songHits[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        if asTabRoot { onSelectSong?() }
        else { dismiss(animated: true) { [weak self] in self?.onSelectSong?() } }
    }

    func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard !showingSuggestions && indexPath.section == 2 else { return nil }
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
        guard !showingSuggestions && indexPath.section == 2 else { return nil }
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
