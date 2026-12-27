import UIKit

/// Clean themed section header for dark/light UITableViews (prevents iOS 12 bright white plain headers).
func makeThemedSectionHeader(title: String, palette: ThemePalette, rightText: String? = nil) -> UIView {
    let container = UIView()
    container.backgroundColor = palette.bg.withAlphaComponent(0.96)

    let lbl = UILabel()
    lbl.translatesAutoresizingMaskIntoConstraints = false
    lbl.text = title
    lbl.textColor = palette.text
    lbl.font = UIFont.systemFont(ofSize: 13.5, weight: .bold)
    container.addSubview(lbl)

    NSLayoutConstraint.activate([
        lbl.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 16),
        lbl.centerYAnchor.constraint(equalTo: container.centerYAnchor)
    ])

    if let rt = rightText, !rt.isEmpty {
        let rLbl = UILabel()
        rLbl.translatesAutoresizingMaskIntoConstraints = false
        rLbl.text = rt
        rLbl.textColor = palette.subText
        rLbl.font = UIFont.systemFont(ofSize: 12, weight: .medium)
        container.addSubview(rLbl)
        NSLayoutConstraint.activate([
            rLbl.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16),
            rLbl.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            lbl.trailingAnchor.constraint(lessThanOrEqualTo: rLbl.leadingAnchor, constant: -8)
        ])
    } else {
        lbl.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16).isActive = true
    }
    return container
}

/// Reusable 60fps song row with 44x44 rounded album artwork, reuse guard, and optional track number / duration.
final class ArtworkSongCell: UITableViewCell {
    static let reuseId = "ArtworkSongCell"

    private let trackNumLabel = UILabel()
    private let artView = UIImageView()
    private let titleLbl = UILabel()
    private let subLbl = UILabel()
    private let durLbl = UILabel()
    let moreBtn = UIButton(type: .system)
    private var boundVideoId: String?

    var onTapMore: (() -> Void)?

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        contentView.backgroundColor = .clear

        trackNumLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        trackNumLabel.textAlignment = .center
        trackNumLabel.isHidden = true
        trackNumLabel.widthAnchor.constraint(equalToConstant: 22).isActive = true

        artView.layer.cornerRadius = 6
        artView.clipsToBounds = true
        artView.contentMode = .scaleAspectFill
        artView.widthAnchor.constraint(equalToConstant: 44).isActive = true
        artView.heightAnchor.constraint(equalToConstant: 44).isActive = true

        titleLbl.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        titleLbl.numberOfLines = 1
        subLbl.font = UIFont.systemFont(ofSize: 12.5)
        subLbl.numberOfLines = 1

        let textStack = UIStackView(arrangedSubviews: [titleLbl, subLbl])
        textStack.axis = .vertical
        textStack.spacing = 2

        durLbl.font = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        durLbl.setContentHuggingPriority(.required, for: .horizontal)

        moreBtn.setImage(TabIcons.more(), for: .normal)
        moreBtn.widthAnchor.constraint(equalToConstant: 32).isActive = true
        moreBtn.heightAnchor.constraint(equalToConstant: 32).isActive = true
        moreBtn.addTarget(self, action: #selector(handleMore), for: .touchUpInside)

        let row = UIStackView(arrangedSubviews: [trackNumLabel, artView, textStack, durLbl, moreBtn])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 11
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)

        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 7),
            row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -7),
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -10)
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    @objc private func handleMore() {
        onTapMore?()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        boundVideoId = nil
        artView.image = nil
        onTapMore = nil
    }

    func configure(
        song: SongSummary,
        palette: ThemePalette,
        isCurrent: Bool,
        isCached: Bool,
        trackNumber: Int? = nil,
        showArtwork: Bool = true
    ) {
        if let n = trackNumber {
            trackNumLabel.isHidden = false
            trackNumLabel.text = "\(n)"
            trackNumLabel.textColor = isCurrent ? palette.accent : palette.subText
        } else {
            trackNumLabel.isHidden = true
        }

        artView.isHidden = !showArtwork
        artView.backgroundColor = palette.isDark ? UIColor(white: 0.14, alpha: 1.0) : UIColor(white: 0.88, alpha: 1.0)
        titleLbl.text = (isCached ? "● " : "") + song.displayTitle
        titleLbl.textColor = isCurrent ? palette.accent : palette.text
        subLbl.text = trackNumber != nil ? song.displayArtist : song.artistAlbumSubtitle
        subLbl.textColor = palette.subText
        durLbl.text = (song.duration ?? 0) > 0 ? MusicPlayerService.formatTime(song.duration ?? 0) : ""
        durLbl.textColor = palette.subText.withAlphaComponent(0.75)
        moreBtn.tintColor = palette.subText
        backgroundColor = isCurrent ? palette.lyricActiveBg : .clear

        boundVideoId = song.video_id
        if showArtwork {
            if let cached = MusicPlayerService.shared.cachedThumbnail(videoId: song.video_id) {
                artView.image = cached
            } else {
                let vid = song.video_id
                MusicPlayerService.shared.fetchThumbnail(videoId: vid) { [weak self] img in
                    guard let self = self, self.boundVideoId == vid else { return }
                    self.artView.image = img
                }
            }
        }
    }
}

/// Square rounded artwork card used in 2-column Album Grid & Horizontal Carousels.
final class ArtworkGridCell: UICollectionViewCell {
    static let reuseId = "ArtworkGridCell"

    private let imgView = UIImageView()
    private let titleLbl = UILabel()
    private let subLbl = UILabel()
    private var boundVideoId: String?

    override init(frame: CGRect) {
        super.init(frame: frame)
        imgView.translatesAutoresizingMaskIntoConstraints = false
        imgView.layer.cornerRadius = 10
        imgView.clipsToBounds = true
        imgView.contentMode = .scaleAspectFill
        contentView.addSubview(imgView)

        titleLbl.translatesAutoresizingMaskIntoConstraints = false
        titleLbl.font = UIFont.systemFont(ofSize: 13.5, weight: .semibold)
        titleLbl.numberOfLines = 1
        contentView.addSubview(titleLbl)

        subLbl.translatesAutoresizingMaskIntoConstraints = false
        subLbl.font = UIFont.systemFont(ofSize: 12)
        subLbl.numberOfLines = 1
        contentView.addSubview(subLbl)

        NSLayoutConstraint.activate([
            imgView.topAnchor.constraint(equalTo: contentView.topAnchor),
            imgView.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            imgView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            imgView.heightAnchor.constraint(equalTo: imgView.widthAnchor),

            titleLbl.topAnchor.constraint(equalTo: imgView.bottomAnchor, constant: 6),
            titleLbl.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            titleLbl.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),

            subLbl.topAnchor.constraint(equalTo: titleLbl.bottomAnchor, constant: 1),
            subLbl.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            subLbl.trailingAnchor.constraint(equalTo: contentView.trailingAnchor)
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        boundVideoId = nil
        imgView.image = nil
    }

    func configure(title: String, subtitle: String, videoId: String?, palette: ThemePalette, placeholderIcon: UIImage? = nil) {
        imgView.backgroundColor = palette.isDark ? UIColor(white: 0.14, alpha: 1.0) : UIColor(white: 0.89, alpha: 1.0)
        titleLbl.text = title
        titleLbl.textColor = palette.text
        subLbl.text = subtitle
        subLbl.textColor = palette.subText

        boundVideoId = videoId
        if let vid = videoId, !vid.isEmpty {
            imgView.contentMode = .scaleAspectFill
            imgView.tintColor = nil
            if let cached = MusicPlayerService.shared.cachedThumbnail(videoId: vid) {
                imgView.image = cached
            } else {
                MusicPlayerService.shared.fetchThumbnail(videoId: vid) { [weak self] img in
                    guard let self = self, self.boundVideoId == vid else { return }
                    self.imgView.image = img
                }
            }
        } else {
            imgView.contentMode = .center
            imgView.image = placeholderIcon ?? TabIcons.playlistCover()
            imgView.tintColor = palette.subText
        }
    }
}

/// 2-column square artwork Album Grid (Apple Music iOS 12 / BitChord style).
final class AlbumGridViewController: UIViewController, UICollectionViewDataSource, UICollectionViewDelegateFlowLayout {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private var albums: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private let collectionView: UICollectionView

    var onOpenNowPlaying: (() -> Void)?

    init() {
        let layout = UICollectionViewFlowLayout()
        layout.minimumInteritemSpacing = 14
        layout.minimumLineSpacing = 18
        layout.sectionInset = UIEdgeInsets(top: 14, left: 16, bottom: 90, right: 16)
        collectionView = UICollectionView(frame: .zero, collectionViewLayout: layout)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Album"
        albums = svc.allAlbums()

        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.dataSource = self
        collectionView.delegate = self
        collectionView.register(ArtworkGridCell.self, forCellWithReuseIdentifier: ArtworkGridCell.reuseId)
        view.addSubview(collectionView)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        collectionView.backgroundColor = p.bg
        collectionView.reloadData()
    }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        return albums.count
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        guard let cell = collectionView.dequeueReusableCell(withReuseIdentifier: ArtworkGridCell.reuseId, for: indexPath) as? ArtworkGridCell else {
            return UICollectionViewCell()
        }
        let alb = albums[indexPath.item]
        cell.configure(title: alb.name, subtitle: "\(alb.artist) · \(alb.songs.count) bài", videoId: alb.representativeId, palette: theme.palette)
        return cell
    }

    func collectionView(_ collectionView: UICollectionView, layout collectionViewLayout: UICollectionViewLayout, sizeForItemAt indexPath: IndexPath) -> CGSize {
        let w = floor((collectionView.bounds.width - 16 * 2 - 14) / 2.0)
        return CGSize(width: w, height: w + 46)
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        let alb = albums[indexPath.item]
        let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }
}

/// Reusable circular-artwork Artist row cell (with reuse guard).
private final class ArtistRowCell: UITableViewCell {
    static let reuseId = "ArtistRowCell"
    private let artView = UIImageView()
    private let nameLbl = UILabel()
    private let countLbl = UILabel()
    private var boundVid: String?

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        accessoryType = .disclosureIndicator

        artView.layer.cornerRadius = 21
        artView.clipsToBounds = true
        artView.contentMode = .scaleAspectFill
        artView.widthAnchor.constraint(equalToConstant: 42).isActive = true
        artView.heightAnchor.constraint(equalToConstant: 42).isActive = true

        nameLbl.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
        nameLbl.numberOfLines = 1
        countLbl.font = UIFont.systemFont(ofSize: 12.5)
        countLbl.numberOfLines = 1

        let textCol = UIStackView(arrangedSubviews: [nameLbl, countLbl])
        textCol.axis = .vertical
        textCol.spacing = 2

        let row = UIStackView(arrangedSubviews: [artView, textCol])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 12
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)

        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 7),
            row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -7),
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -10)
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func prepareForReuse() {
        super.prepareForReuse()
        boundVid = nil
        artView.image = nil
    }

    func configure(name: String, count: Int, repId: String, palette: ThemePalette) {
        artView.backgroundColor = palette.surface
        nameLbl.text = name
        nameLbl.textColor = palette.text
        countLbl.text = "\(count) bài hát"
        countLbl.textColor = palette.subText

        boundVid = repId
        if let cached = MusicPlayerService.shared.cachedThumbnail(videoId: repId) {
            artView.image = cached
        } else {
            MusicPlayerService.shared.fetchThumbnail(videoId: repId) { [weak self] img in
                guard let self = self, self.boundVid == repId else { return }
                self.artView.image = img
            }
        }
    }
}

private func zmSectionKey(for text: String) -> String {
    let norm = TextNorm.normalize(text)
    guard let ch = norm.first else { return "#" }
    let s = String(ch).uppercased()
    if s >= "A" && s <= "Z" { return s }
    return "#"
}

/// Artists List with real circular artwork & A-Z section index (Apple Music iOS 12 style).
final class ArtistListViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let tableView = UITableView(frame: .zero, style: .plain)
    private var sectionKeys: [String] = []
    private var grouped: [String: [(name: String, representativeId: String, songs: [SongSummary])]] = [:]
    var onOpenNowPlaying: (() -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Nghệ sĩ"
        let artists = svc.allArtists().sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        for a in artists {
            let k = zmSectionKey(for: a.name)
            grouped[k, default: []].append(a)
        }
        sectionKeys = grouped.keys.sorted {
            if $0 == "#" { return false }
            if $1 == "#" { return true }
            return $0 < $1
        }

        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = 56
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 86, right: 0)
        tableView.register(ArtistRowCell.self, forCellReuseIdentifier: ArtistRowCell.reuseId)
        tableView.tableFooterView = UIView()
        view.addSubview(tableView)
        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        tableView.sectionIndexColor = p.accent
        tableView.reloadData()
    }

    func numberOfSections(in tableView: UITableView) -> Int { return sectionKeys.count }
    func sectionIndexTitles(for tableView: UITableView) -> [String]? { return sectionKeys.count > 4 ? sectionKeys : nil }
    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat { return 26 }
    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        return makeThemedSectionHeader(title: sectionKeys[section], palette: theme.palette)
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return grouped[sectionKeys[section]]?.count ?? 0
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard let cell = tableView.dequeueReusableCell(withIdentifier: ArtistRowCell.reuseId, for: indexPath) as? ArtistRowCell,
              let a = grouped[sectionKeys[indexPath.section]]?[indexPath.row] else {
            return UITableViewCell()
        }
        cell.configure(name: a.name, count: a.songs.count, repId: a.representativeId, palette: theme.palette)
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard let a = grouped[sectionKeys[indexPath.section]]?[indexPath.row] else { return }
        let vc = MediaDetailViewController(kind: .artist, title: a.name, subtitle: "\(a.songs.count) bài hát", representativeId: a.representativeId, songs: a.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }
}

/// Local non-DRM songs from stock Music.app via public MPMediaQuery.
final class LocalSongsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let theme = ThemeManager.shared
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let emptyLabel = UILabel()
    private var tracks: [LocalTrack] = []
    var onOpenNowPlaying: (() -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Nhạc trên máy"
        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = 58
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 86, right: 0)
        tableView.tableFooterView = UIView()
        view.addSubview(tableView)

        emptyLabel.translatesAutoresizingMaskIntoConstraints = false
        emptyLabel.numberOfLines = 0
        emptyLabel.textAlignment = .center
        emptyLabel.font = UIFont.systemFont(ofSize: 15)
        emptyLabel.isHidden = true
        view.addSubview(emptyLabel)

        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            emptyLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            emptyLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            emptyLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28)
        ])

        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        emptyLabel.textColor = p.subText

        LocalMediaService.shared.fetchLocalTracks(requestPermission: true) { [weak self] items, status in
            guard let self = self else { return }
            self.tracks = items
            if status != .authorized {
                self.emptyLabel.text = "Chưa được cấp quyền đọc thư viện Nhạc.\nVào Cài đặt iPhone → Zunni Music → Phương tiện & Apple Music để bật."
                self.emptyLabel.isHidden = false
            } else if items.isEmpty {
                self.emptyLabel.text = "Chưa có file nhạc local nào trong ứng dụng Nhạc gốc (không tính bài DRM Apple Music)."
                self.emptyLabel.isHidden = false
            } else {
                self.emptyLabel.isHidden = true
            }
            self.tableView.reloadData()
        }
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return tracks.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let cell = tableView.dequeueReusableCell(withIdentifier: "LCell") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "LCell")
        let t = tracks[indexPath.row]
        cell.backgroundColor = .clear
        cell.imageView?.image = t.artwork ?? TabIcons.songNote()
        cell.imageView?.tintColor = p.accent
        cell.textLabel?.text = t.title
        cell.textLabel?.textColor = p.text
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        cell.detailTextLabel?.text = t.album.isEmpty ? t.artist : "\(t.artist) · \(t.album)"
        cell.detailTextLabel?.textColor = p.subText
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        MusicPlayerService.shared.playLocalTrack(tracks[indexPath.row])
        onOpenNowPlaying?()
    }
}

/// Playlists list (auto "Nhạc đã thích" + custom user playlists).
final class PlaylistListViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let tableView = UITableView(frame: .zero, style: .plain)
    var onOpenNowPlaying: (() -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Playlist"
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .add, target: self, action: #selector(onCreate))

        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 86, right: 0)
        tableView.tableFooterView = UIView()
        view.addSubview(tableView)
        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(reload), name: .zmPlaylistsChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(reload), name: .zmThemeChanged, object: nil)
        reload()
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func reload() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        tableView.reloadData()
    }

    @objc private func onCreate() {
        let prompt = UIAlertController(title: "Tạo playlist mới", message: "Lưu cục bộ ngay trên máy.", preferredStyle: .alert)
        prompt.addTextField { $0.placeholder = "Tên playlist..." }
        prompt.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        prompt.addAction(UIAlertAction(title: "Tạo", style: .default) { [weak self] _ in
            self?.svc.createPlaylist(name: prompt.textFields?.first?.text ?? "")
        })
        present(prompt, animated: true)
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return 1 + svc.playlists.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        cell.backgroundColor = .clear
        cell.accessoryType = .disclosureIndicator
        if indexPath.row == 0 {
            let favs = svc.favoriteSongs()
            cell.imageView?.image = TabIcons.heartFill()
            cell.imageView?.tintColor = p.accent
            cell.textLabel?.text = "Nhạc đã thích"
            cell.textLabel?.textColor = p.text
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
            cell.detailTextLabel?.text = "Tự động · \(favs.count) bài hát"
            cell.detailTextLabel?.textColor = p.subText
            return cell
        }
        let pl = svc.playlists[indexPath.row - 1]
        cell.imageView?.image = TabIcons.playlistCover()
        cell.imageView?.tintColor = p.text
        cell.textLabel?.text = pl.name
        cell.textLabel?.textColor = p.text
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
        cell.detailTextLabel?.text = "\(pl.songIds.count) bài hát"
        cell.detailTextLabel?.textColor = p.subText
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.row == 0 {
            let favs = svc.favoriteSongs()
            let vc = MediaDetailViewController(kind: .playlist, title: "Nhạc đã thích", subtitle: "Playlist tự động", representativeId: favs.first?.video_id, songs: favs)
            vc.onOpenNowPlaying = onOpenNowPlaying
            navigationController?.pushViewController(vc, animated: true)
            return
        }
        let pl = svc.playlists[indexPath.row - 1]
        let byId = Dictionary(uniqueKeysWithValues: svc.library.map { ($0.video_id, $0) })
        let items = pl.songIds.compactMap { byId[$0] }
        let vc = MediaDetailViewController(kind: .playlist, title: pl.name, subtitle: "Playlist cá nhân", representativeId: items.first?.video_id, songs: items, playlistId: pl.id)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        if indexPath.row > 0 && editingStyle == .delete {
            svc.deletePlaylist(id: svc.playlists[indexPath.row - 1].id)
        }
    }
}

/// Unified Apple Music iOS 12 + BitChord detail page for Albums, Artists, Playlists, or Song Lists.
final class MediaDetailViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    enum Kind { case album, artist, playlist, songs }

    enum SortMode { case titleAZ, artist, newest }

    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let kind: Kind
    private let pageTitle: String
    private let subtitleText: String
    private let representativeId: String?
    private var songs: [SongSummary]
    private var sortMode: SortMode = .titleAZ
    private var sectionKeys: [String] = []
    private var groupedSongs: [String: [SongSummary]] = [:]
    private let playlistId: String?
    private let tableView = UITableView(frame: .zero, style: .plain)

    var onOpenNowPlaying: (() -> Void)?

    init(kind: Kind, title: String, subtitle: String, representativeId: String?, songs: [SongSummary], playlistId: String? = nil) {
        self.kind = kind
        self.pageTitle = title
        self.subtitleText = subtitle
        self.representativeId = representativeId
        self.songs = songs
        self.playlistId = playlistId
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private var useAZSections: Bool {
        return kind == .songs && sortMode == .titleAZ && songs.count > 15
    }

    private func rebuildSections() {
        switch sortMode {
        case .titleAZ:
            songs.sort { $0.displayTitle.localizedCaseInsensitiveCompare($1.displayTitle) == .orderedAscending }
        case .artist:
            songs.sort { $0.displayArtist.localizedCaseInsensitiveCompare($1.displayArtist) == .orderedAscending }
        case .newest:
            songs.sort { ($0.updated_at ?? 0) > ($1.updated_at ?? 0) }
        }
        groupedSongs = [:]
        if useAZSections {
            for s in songs {
                let k = zmSectionKey(for: s.displayTitle)
                groupedSongs[k, default: []].append(s)
            }
            sectionKeys = groupedSongs.keys.sorted {
                if $0 == "#" { return false }
                if $1 == "#" { return true }
                return $0 < $1
            }
        } else {
            sectionKeys = []
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = kind == .songs ? pageTitle : ""

        if kind == .songs {
            navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Sắp xếp", style: .plain, target: self, action: #selector(onTapSort))
            rebuildSections()
        } else if !songs.isEmpty {
            let dlBtn = UIBarButtonItem(image: TabIcons.offline(), style: .plain, target: self, action: #selector(onDownloadAll))
            navigationItem.rightBarButtonItem = dlBtn
        }

        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = 58
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 92, right: 0)
        tableView.register(ArtworkSongCell.self, forCellReuseIdentifier: ArtworkSongCell.reuseId)
        tableView.tableFooterView = UIView()
        view.addSubview(tableView)

        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])

        if kind != .songs {
            tableView.tableHeaderView = buildHeader()
        }
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(onChanged), name: .zmSongChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onChanged), name: .zmCacheUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
    }

    @objc private func onTapSort() {
        let sheet = UIAlertController(title: "Sắp xếp bài hát", message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Tên bài hát (A–Z)", style: .default) { [weak self] _ in
            self?.sortMode = .titleAZ
            self?.rebuildSections()
            self?.tableView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Nghệ sĩ (A–Z)", style: .default) { [weak self] _ in
            self?.sortMode = .artist
            self?.rebuildSections()
            self?.tableView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Mới thêm nhất", style: .default) { [weak self] _ in
            self?.sortMode = .newest
            self?.rebuildSections()
            self?.tableView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    @objc private func onDownloadAll() {
        let missing = songs.filter { !cache.isCached(videoId: $0.video_id) }
        guard !missing.isEmpty else {
            let a = UIAlertController(title: "Đã tải xong", message: "Tất cả bài hát trong danh sách này đều đã lưu trên máy.", preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default))
            present(a, animated: true)
            return
        }
        navigationItem.rightBarButtonItem?.isEnabled = false
        svc.downloadSongsOffline(missing, progress: { [weak self] cur, total in
            self?.title = "Đang tải \(cur)/\(total)..."
        }, completion: { [weak self] ok, total in
            self?.title = ""
            self?.navigationItem.rightBarButtonItem?.isEnabled = true
            self?.tableView.reloadData()
            let a = UIAlertController(title: "Tải offline hoàn tất", message: "Đã lưu \(ok)/\(total) bài hát vào bộ nhớ máy.", preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default))
            self?.present(a, animated: true)
        })
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func onChanged() { tableView.reloadData() }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        tableView.sectionIndexColor = p.accent
        if kind != .songs {
            tableView.tableHeaderView = buildHeader()
        }
        tableView.reloadData()
    }

    private func buildHeader() -> UIView {
        let p = theme.palette
        let w = UIScreen.main.bounds.width
        let header = UIView(frame: CGRect(x: 0, y: 0, width: w, height: kind == .album ? 250 : 272))
        header.backgroundColor = .clear

        let artSize: CGFloat = kind == .album ? 124 : 132
        let art = UIImageView()
        art.translatesAutoresizingMaskIntoConstraints = false
        art.layer.cornerRadius = kind == .artist ? artSize * 0.5 : 12
        art.clipsToBounds = true
        art.contentMode = .scaleAspectFill
        art.backgroundColor = p.isDark ? UIColor(white: 0.14, alpha: 1.0) : UIColor(white: 0.88, alpha: 1.0)
        if let vid = representativeId {
            if let cached = svc.cachedThumbnail(videoId: vid) {
                art.image = cached
            } else {
                svc.fetchThumbnail(videoId: vid) { img in art.image = img }
            }
        } else {
            art.contentMode = .center
            art.image = TabIcons.playlistCover()
            art.tintColor = p.subText
        }
        header.addSubview(art)

        let titleLbl = UILabel()
        titleLbl.text = pageTitle
        titleLbl.textColor = p.text
        titleLbl.font = UIFont.systemFont(ofSize: 21, weight: .bold)
        titleLbl.numberOfLines = 2
        titleLbl.textAlignment = .center

        let subLbl = UILabel()
        subLbl.text = "\(subtitleText) · \(songs.count) bài · \(MusicPlayerService.formatTotalDuration(songs))"
        subLbl.textColor = p.subText
        subLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .medium)
        subLbl.numberOfLines = 1
        subLbl.textAlignment = .center

        let metaStack = UIStackView(arrangedSubviews: [titleLbl, subLbl])
        metaStack.axis = .vertical
        metaStack.spacing = 4
        metaStack.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(metaStack)

        let playBtn = UIButton(type: .system)
        playBtn.setTitle("  ▶  Phát", for: .normal)
        playBtn.setTitleColor(.white, for: .normal)
        playBtn.backgroundColor = p.accent
        playBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .bold)
        playBtn.layer.cornerRadius = 21
        playBtn.heightAnchor.constraint(equalToConstant: 42).isActive = true
        playBtn.addTarget(self, action: #selector(onPlayAll), for: .touchUpInside)
        playBtn.enableSpringTap()

        let shufBtn = UIButton(type: .system)
        shufBtn.setTitle("  Trộn bài", for: .normal)
        shufBtn.setImage(PlayerIcons.shuffle(), for: .normal)
        shufBtn.tintColor = p.text
        shufBtn.setTitleColor(p.text, for: .normal)
        shufBtn.backgroundColor = p.surface
        shufBtn.layer.borderWidth = 1
        shufBtn.layer.borderColor = p.border.cgColor
        shufBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        shufBtn.layer.cornerRadius = 21
        shufBtn.heightAnchor.constraint(equalToConstant: 42).isActive = true
        shufBtn.addTarget(self, action: #selector(onShufflePlay), for: .touchUpInside)
        shufBtn.enableSpringTap()

        let btnRow = UIStackView(arrangedSubviews: [playBtn, shufBtn])
        btnRow.axis = .horizontal
        btnRow.spacing = 12
        btnRow.distribution = .fillEqually
        btnRow.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(btnRow)

        NSLayoutConstraint.activate([
            art.topAnchor.constraint(equalTo: header.topAnchor, constant: 12),
            art.centerXAnchor.constraint(equalTo: header.centerXAnchor),
            art.widthAnchor.constraint(equalToConstant: artSize),
            art.heightAnchor.constraint(equalToConstant: artSize),

            metaStack.topAnchor.constraint(equalTo: art.bottomAnchor, constant: 10),
            metaStack.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 18),
            metaStack.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -18),

            btnRow.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 18),
            btnRow.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -18),
            btnRow.bottomAnchor.constraint(equalTo: header.bottomAnchor, constant: -12)
        ])

        return header
    }

    @objc private func onPlayAll() {
        startSongs(songs)
    }

    @objc private func onShufflePlay() {
        startSongs(songs.shuffled())
    }

    private func startSongs(_ list: [SongSummary]) {
        guard let first = list.first else { return }
        svc.clearQueue()
        for s in list.dropFirst().prefix(100) {
            svc.addToQueue(s)
        }
        svc.loadAndPlay(videoId: first.video_id)
        onOpenNowPlaying?()
    }

    private func song(at indexPath: IndexPath) -> SongSummary {
        if useAZSections {
            return groupedSongs[sectionKeys[indexPath.section]]![indexPath.row]
        }
        return songs[indexPath.row]
    }

    func numberOfSections(in tableView: UITableView) -> Int {
        return useAZSections ? sectionKeys.count : 1
    }

    func sectionIndexTitles(for tableView: UITableView) -> [String]? {
        return useAZSections ? sectionKeys : nil
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        return useAZSections ? 26 : 0
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        guard useAZSections else { return nil }
        return makeThemedSectionHeader(title: sectionKeys[section], palette: theme.palette)
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return useAZSections ? (groupedSongs[sectionKeys[section]]?.count ?? 0) : songs.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as? ArtworkSongCell else {
            return UITableViewCell()
        }
        let s = song(at: indexPath)
        let isCur = (svc.currentSong?.video_id == s.video_id)
        cell.configure(
            song: s,
            palette: theme.palette,
            isCurrent: isCur,
            isCached: cache.isCached(videoId: s.video_id),
            trackNumber: kind == .album ? indexPath.row + 1 : nil,
            showArtwork: kind != .album
        )
        cell.onTapMore = { [weak self] in
            guard let self = self else { return }
            presentSongActionSheet(from: self, song: s)
        }
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let s = song(at: indexPath)
        svc.loadAndPlay(videoId: s.video_id)
        onOpenNowPlaying?()
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        guard let pid = playlistId, editingStyle == .delete else { return }
        let removed = songs.remove(at: indexPath.row)
        svc.removeSong(removed.video_id, fromPlaylist: pid)
        tableView.deleteRows(at: [indexPath], with: .automatic)
    }
}
