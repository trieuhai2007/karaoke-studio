import UIKit

final class SearchViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let searchBar = UISearchBar()
    private let countLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)
    private var results: [SongSummary] = []

    var onSelectSong: (() -> Void)?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Tìm kiếm"
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Đóng", style: .done, target: self, action: #selector(onClose))

        searchBar.delegate = self
        searchBar.placeholder = "Tìm bài hát, ca sĩ, album..."
        searchBar.searchBarStyle = .minimal
        searchBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(searchBar)

        countLabel.font = UIFont.systemFont(ofSize: 12)
        countLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(countLabel)

        tableView.backgroundColor = .clear
        tableView.keyboardDismissMode = .onDrag
        tableView.dataSource = self
        tableView.delegate = self
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            searchBar.topAnchor.constraint(equalTo: guide.topAnchor, constant: 4),
            searchBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 8),
            searchBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -8),

            countLabel.topAnchor.constraint(equalTo: searchBar.bottomAnchor, constant: 4),
            countLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            countLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            tableView.topAnchor.constraint(equalTo: countLabel.bottomAnchor, constant: 4),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])

        applyTheme()
        runSearch("")
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        searchBar.becomeFirstResponder()
    }

    private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        navigationController?.navigationBar.barStyle = p.isDark ? .black : .default
        navigationController?.navigationBar.tintColor = p.accent
        searchBar.barStyle = p.isDark ? .black : .default
        countLabel.textColor = p.subText
        tableView.separatorColor = p.border
    }

    @objc private func onClose() {
        dismiss(animated: true)
    }

    private func runSearch(_ q: String) {
        let norm = TextNorm.normalize(q)
        let pool = svc.availableIds.isEmpty ? svc.library : svc.library.filter { svc.isAvailable($0.video_id) }
        if norm.isEmpty {
            results = Array(pool.prefix(60))
            countLabel.text = "Sẵn sàng \(pool.count) bài hát"
        } else {
            results = pool.filter { $0.normalizedSearch.contains(norm) }
            countLabel.text = "\(results.count) kết quả"
        }
        tableView.reloadData()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        runSearch(searchText)
    }

    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
        searchBar.resignFirstResponder()
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return results.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let cell = tableView.dequeueReusableCell(withIdentifier: "SCell") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "SCell")
        let s = results[indexPath.row]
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
        more.frame = CGRect(x: 0, y: 0, width: 34, height: 34)
        more.tag = indexPath.row
        more.addTarget(self, action: #selector(onMore(_:)), for: .touchUpInside)
        cell.accessoryView = more
        return cell
    }

    @objc private func onMore(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < results.count else { return }
        let song = results[sender.tag]
        presentSongActionSheet(from: self, song: song)
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let s = results[indexPath.row]
        svc.loadAndPlay(videoId: s.video_id)
        dismiss(animated: true) { [weak self] in
            self?.onSelectSong?()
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
            let name = prompt.textFields?.first?.text ?? ""
            let pl = svc.createPlaylist(name: name)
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
