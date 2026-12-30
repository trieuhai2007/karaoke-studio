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
    private let eqDim = UIView()
    private let eqArt = EqualizerView()
    private let eqNum = EqualizerView()
    private var currentIsCurrent = false
    private var showsTrackNum = false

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

        // Animated equalizer: dim overlay on artwork rows, inline slot on album track-number rows
        eqDim.translatesAutoresizingMaskIntoConstraints = false
        eqDim.backgroundColor = UIColor(white: 0.0, alpha: 0.42)
        eqDim.isHidden = true
        artView.addSubview(eqDim)
        eqArt.translatesAutoresizingMaskIntoConstraints = false
        eqArt.barColor = .white
        eqDim.addSubview(eqArt)
        eqNum.translatesAutoresizingMaskIntoConstraints = false
        eqNum.isHidden = true
        trackNumLabel.addSubview(eqNum)
        NSLayoutConstraint.activate([
            eqDim.topAnchor.constraint(equalTo: artView.topAnchor),
            eqDim.bottomAnchor.constraint(equalTo: artView.bottomAnchor),
            eqDim.leadingAnchor.constraint(equalTo: artView.leadingAnchor),
            eqDim.trailingAnchor.constraint(equalTo: artView.trailingAnchor),
            eqArt.centerXAnchor.constraint(equalTo: eqDim.centerXAnchor),
            eqArt.centerYAnchor.constraint(equalTo: eqDim.centerYAnchor),
            eqArt.widthAnchor.constraint(equalToConstant: 16),
            eqArt.heightAnchor.constraint(equalToConstant: 14),
            eqNum.centerXAnchor.constraint(equalTo: trackNumLabel.centerXAnchor),
            eqNum.centerYAnchor.constraint(equalTo: trackNumLabel.centerYAnchor),
            eqNum.widthAnchor.constraint(equalToConstant: 14),
            eqNum.heightAnchor.constraint(equalToConstant: 12)
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(onPlaybackChanged), name: .zmPlaybackStateChanged, object: nil)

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

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func onPlaybackChanged() { refreshEQ() }

    private func refreshEQ() {
        let playing = MusicPlayerService.shared.isPlaying
        let onArt = currentIsCurrent && !artView.isHidden
        let onNum = currentIsCurrent && artView.isHidden && showsTrackNum
        eqDim.isHidden = !onArt
        eqNum.isHidden = !onNum
        eqArt.setAnimating(onArt && playing)
        eqNum.setAnimating(onNum && playing)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        boundVideoId = nil
        artView.image = nil
        currentIsCurrent = false
        showsTrackNum = false
        eqArt.setAnimating(false)
        eqNum.setAnimating(false)
        eqDim.isHidden = true
        eqNum.isHidden = true
        contentView.transform = .identity
        contentView.alpha = 1.0
        moreBtn.isHidden = false
        moreBtn.setImage(TabIcons.more(), for: .normal)
        onTapMore = nil
    }

    override func setHighlighted(_ highlighted: Bool, animated: Bool) {
        super.setHighlighted(highlighted, animated: animated)
        let targetScale: CGFloat = highlighted ? 0.985 : 1.0
        let targetAlpha: CGFloat = highlighted ? 0.78 : 1.0
        let block = {
            self.contentView.transform = highlighted ? CGAffineTransform(scaleX: targetScale, y: targetScale) : .identity
            self.contentView.alpha = targetAlpha
        }
        if animated {
            UIView.animate(withDuration: highlighted ? 0.08 : 0.24, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: block, completion: nil)
        } else {
            block()
        }
    }

    func configure(
        song: SongSummary,
        palette: ThemePalette,
        isCurrent: Bool,
        isCached: Bool,
        trackNumber: Int? = nil,
        showArtwork: Bool = true,
        showAlbum: Bool = true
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
        subLbl.text = (trackNumber != nil || !showAlbum) ? song.displayArtist : song.artistAlbumSubtitle
        subLbl.textColor = palette.subText
        durLbl.text = (song.duration ?? 0) > 0 ? MusicPlayerService.formatTime(song.duration ?? 0) : ""
        durLbl.textColor = palette.subText.withAlphaComponent(0.75)
        moreBtn.tintColor = palette.subText
        backgroundColor = isCurrent ? palette.lyricActiveBg : .clear

        boundVideoId = song.video_id
        currentIsCurrent = isCurrent
        showsTrackNum = (trackNumber != nil)
        eqNum.barColor = palette.accent
        if isCurrent && trackNumber != nil { trackNumLabel.text = nil }
        refreshEQ()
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
        contentView.transform = .identity
        contentView.alpha = 1.0
    }

    override var isHighlighted: Bool {
        didSet {
            UIView.animate(withDuration: isHighlighted ? 0.09 : 0.30, delay: 0, usingSpringWithDamping: isHighlighted ? 1.0 : 0.68, initialSpringVelocity: 0.4, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
                self.contentView.transform = self.isHighlighted ? CGAffineTransform(scaleX: 0.955, y: 0.955) : .identity
                self.contentView.alpha = self.isHighlighted ? 0.88 : 1.0
            }, completion: nil)
        }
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
    private let savedOnly: Bool
    private let emptyBox = UIStackView()
    private let emptyTitleLbl = UILabel()
    private let emptySubLbl = UILabel()
    private let browseAllBtn = UIButton(type: .system)

    var onOpenNowPlaying: (() -> Void)?

    init(savedOnly: Bool = false) {
        self.savedOnly = savedOnly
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

    enum AlbumSortMode { case newestYear, titleAZ, trackCount }
    private var albumSortMode: AlbumSortMode = .newestYear

    override func viewDidLoad() {
        super.viewDidLoad()
        title = savedOnly ? "Album đã lưu" : "Album"
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Sắp xếp", style: .plain, target: self, action: #selector(onTapSortAlbums))

        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.dataSource = self
        collectionView.delegate = self
        collectionView.register(ArtworkGridCell.self, forCellWithReuseIdentifier: ArtworkGridCell.reuseId)
        view.addSubview(collectionView)

        emptyBox.axis = .vertical
        emptyBox.alignment = .center
        emptyBox.spacing = 10
        emptyBox.isHidden = true
        emptyBox.translatesAutoresizingMaskIntoConstraints = false

        emptyTitleLbl.text = "Chưa có Album đã lưu"
        emptyTitleLbl.font = UIFont.systemFont(ofSize: 18, weight: .bold)
        emptyTitleLbl.textAlignment = .center

        emptySubLbl.text = "Mở một Album và bấm \"+ Thêm vào Thư viện\" để lưu vào đây."
        emptySubLbl.font = UIFont.systemFont(ofSize: 14)
        emptySubLbl.textAlignment = .center
        emptySubLbl.numberOfLines = 0

        browseAllBtn.setTitle("Xem tất cả Album trong kho", for: .normal)
        browseAllBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        browseAllBtn.isHidden = !savedOnly
        browseAllBtn.addTarget(self, action: #selector(onTapBrowseAllAlbums), for: .touchUpInside)

        let emptyIcon = UIImageView(image: TabIcons.albumDisc())
        emptyIcon.tintColor = theme.palette.subText.withAlphaComponent(0.7)
        emptyIcon.contentMode = .scaleAspectFit
        emptyIcon.widthAnchor.constraint(equalToConstant: 28).isActive = true
        emptyIcon.heightAnchor.constraint(equalToConstant: 28).isActive = true
        emptyBox.addArrangedSubview(emptyIcon)
        emptyBox.setCustomSpacing(ZM.Space.m, after: emptyIcon)
        emptyBox.addArrangedSubview(emptyTitleLbl)
        emptyBox.addArrangedSubview(emptySubLbl)
        emptyBox.addArrangedSubview(browseAllBtn)
        emptyBox.setCustomSpacing(16, after: emptySubLbl)
        view.addSubview(emptyBox)

        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            emptyBox.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -24),
            emptyBox.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            emptyBox.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28)
        ])
        reloadDataSource()
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDataChanged), name: .zmPersonalLibraryChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDataChanged), name: .zmLibraryUpdated, object: nil)
    }

    @objc private func onDataChanged() {
        reloadDataSource()
    }

    private func reloadDataSource() {
        albums = savedOnly ? svc.savedAlbumsList() : svc.allAlbums()
        applyAlbumSort()
        let isEmpty = albums.isEmpty
        emptyBox.isHidden = !isEmpty
        collectionView.isHidden = isEmpty
        collectionView.reloadData()
    }

    @objc private func onTapBrowseAllAlbums() {
        let vc = AlbumGridViewController(savedOnly: false)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    private func applyAlbumSort() {
        switch albumSortMode {
        case .newestYear:
            albums.sort { a, b in
                let ya = a.songs.reduce(0) { max($0, $1.year ?? 0) }
                let yb = b.songs.reduce(0) { max($0, $1.year ?? 0) }
                if ya != yb { return ya > yb }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        case .titleAZ:
            albums.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        case .trackCount:
            albums.sort {
                if $0.songs.count != $1.songs.count { return $0.songs.count > $1.songs.count }
                return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }
        }
    }

    @objc private func onTapSortAlbums() {
        let sheet = UIAlertController(title: "Sắp xếp Album", message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Mới nhất (Năm phát hành)", style: .default) { [weak self] _ in
            self?.albumSortMode = .newestYear
            self?.applyAlbumSort()
            self?.collectionView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Tên Album (A–Z)", style: .default) { [weak self] _ in
            self?.albumSortMode = .titleAZ
            self?.applyAlbumSort()
            self?.collectionView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Nhiều bài nhất", style: .default) { [weak self] _ in
            self?.albumSortMode = .trackCount
            self?.applyAlbumSort()
            self?.collectionView.reloadData()
        })
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        collectionView.backgroundColor = p.bg
        emptyTitleLbl.textColor = p.text
        emptySubLbl.textColor = p.subText
        browseAllBtn.setTitleColor(p.accent, for: .normal)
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
        let yr = alb.songs.reduce(0) { max($0, $1.year ?? 0) }
        let sub = yr > 0 ? "\(alb.artist) · \(yr)" : "\(alb.artist) · \(alb.songs.count) bài"
        cell.configure(title: alb.name, subtitle: sub, videoId: alb.representativeId, palette: theme.palette)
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
final class ArtistRowCell: UITableViewCell {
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
        contentView.transform = .identity
        contentView.alpha = 1.0
    }

    override func setHighlighted(_ highlighted: Bool, animated: Bool) {
        super.setHighlighted(highlighted, animated: animated)
        let block = {
            self.contentView.transform = highlighted ? CGAffineTransform(scaleX: 0.985, y: 0.985) : .identity
            self.contentView.alpha = highlighted ? 0.78 : 1.0
        }
        if animated {
            UIView.animate(withDuration: highlighted ? 0.08 : 0.24, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: block, completion: nil)
        } else {
            block()
        }
    }

    func configure(name: String, count: Int, repId: String, palette: ThemePalette) {
        artView.backgroundColor = palette.surface
        nameLbl.text = name
        nameLbl.textColor = palette.text
        countLbl.text = "\(count) bài hát"
        countLbl.textColor = palette.subText

        boundVid = name + "|" + repId
        if let avatar = MusicPlayerService.shared.cachedArtistAvatar(artistName: name) {
            artView.image = avatar
        } else {
            if let placeholder = MusicPlayerService.shared.cachedThumbnail(videoId: repId) {
                artView.image = placeholder
            }
            let expectedKey = boundVid
            MusicPlayerService.shared.fetchArtistAvatar(artistName: name, fallbackVideoId: repId) { [weak self] img in
                guard let self = self, self.boundVid == expectedKey, let img = img else { return }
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
    private let savedOnly: Bool
    private let emptyBox = UIStackView()
    private let emptyTitleLbl = UILabel()
    private let emptySubLbl = UILabel()
    private let browseAllBtn = UIButton(type: .system)
    var onOpenNowPlaying: (() -> Void)?

    init(savedOnly: Bool = false) {
        self.savedOnly = savedOnly
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = savedOnly ? "Nghệ sĩ đã lưu" : "Nghệ sĩ"

        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = 56
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 86, right: 0)
        tableView.register(ArtistRowCell.self, forCellReuseIdentifier: ArtistRowCell.reuseId)
        tableView.tableFooterView = UIView()
        view.addSubview(tableView)

        emptyBox.axis = .vertical
        emptyBox.alignment = .center
        emptyBox.spacing = 10
        emptyBox.isHidden = true
        emptyBox.translatesAutoresizingMaskIntoConstraints = false

        emptyTitleLbl.text = "Chưa có Nghệ sĩ đã lưu"
        emptyTitleLbl.font = UIFont.systemFont(ofSize: 18, weight: .bold)
        emptyTitleLbl.textAlignment = .center

        emptySubLbl.text = "Mở trang Nghệ sĩ và bấm \"+ Thư viện\" để theo dõi tại đây."
        emptySubLbl.font = UIFont.systemFont(ofSize: 14)
        emptySubLbl.textAlignment = .center
        emptySubLbl.numberOfLines = 0

        browseAllBtn.setTitle("Xem tất cả Nghệ sĩ trong kho", for: .normal)
        browseAllBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        browseAllBtn.isHidden = !savedOnly
        browseAllBtn.addTarget(self, action: #selector(onTapBrowseAllArtists), for: .touchUpInside)

        let emptyIcon = UIImageView(image: TabIcons.artist())
        emptyIcon.tintColor = theme.palette.subText.withAlphaComponent(0.7)
        emptyIcon.contentMode = .scaleAspectFit
        emptyIcon.widthAnchor.constraint(equalToConstant: 28).isActive = true
        emptyIcon.heightAnchor.constraint(equalToConstant: 28).isActive = true
        emptyBox.addArrangedSubview(emptyIcon)
        emptyBox.setCustomSpacing(ZM.Space.m, after: emptyIcon)
        emptyBox.addArrangedSubview(emptyTitleLbl)
        emptyBox.addArrangedSubview(emptySubLbl)
        emptyBox.addArrangedSubview(browseAllBtn)
        emptyBox.setCustomSpacing(16, after: emptySubLbl)
        view.addSubview(emptyBox)

        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            emptyBox.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -24),
            emptyBox.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            emptyBox.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28)
        ])
        reloadDataSource()
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDataChanged), name: .zmPersonalLibraryChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDataChanged), name: .zmLibraryUpdated, object: nil)
    }

    @objc private func onDataChanged() {
        reloadDataSource()
    }

    private func reloadDataSource() {
        grouped = [:]
        let source = savedOnly ? svc.savedArtistsList() : svc.allArtists()
        let artists = source.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        for a in artists {
            let k = zmSectionKey(for: a.name)
            grouped[k, default: []].append(a)
        }
        sectionKeys = grouped.keys.sorted {
            if $0 == "#" { return false }
            if $1 == "#" { return true }
            return $0 < $1
        }
        let isEmpty = sectionKeys.isEmpty
        emptyBox.isHidden = !isEmpty
        tableView.isHidden = isEmpty
        tableView.reloadData()
    }

    @objc private func onTapBrowseAllArtists() {
        let vc = ArtistListViewController(savedOnly: false)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        tableView.sectionIndexColor = p.accent
        emptyTitleLbl.textColor = p.text
        emptySubLbl.textColor = p.subText
        browseAllBtn.setTitleColor(p.accent, for: .normal)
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
        NotificationCenter.default.addObserver(self, selector: #selector(reload), name: .zmLibraryUpdated, object: nil)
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
        if let fp = svc.featuredPlaylists.first(where: { $0.title.localizedCaseInsensitiveCompare(pl.name) == .orderedSame }) {
            cell.imageView?.image = EditorialCovers.thumbnail(for: fp).withRenderingMode(.alwaysOriginal)
        } else {
            cell.imageView?.image = TabIcons.playlistCover()
            cell.imageView?.tintColor = p.text
        }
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
        let matchedFeatured = svc.featuredPlaylists.first(where: { $0.title.localizedCaseInsensitiveCompare(pl.name) == .orderedSame })
        let customCover = matchedFeatured.map { EditorialCovers.cover(for: $0) }
        let vc = MediaDetailViewController(
            kind: .playlist,
            title: pl.name,
            subtitle: matchedFeatured?.subtitle ?? "Playlist cá nhân",
            representativeId: items.first?.video_id,
            songs: items,
            playlistId: pl.id,
            customCoverImage: customCover,
            featuredPlaylist: matchedFeatured
        )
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
    private let customCoverImage: UIImage?
    private let featuredPlaylist: FeaturedPlaylist?
    private let tableView = UITableView(frame: .zero, style: .plain)
    private var relatedAlbumItems: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var artistAlbumItems: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var similarArtistItems: [(name: String, representativeId: String, songs: [SongSummary])] = []
    private var artistAllSongs: [SongSummary] = []
    private var artistExpandedAll = false
    private let saveLibBtn = UIButton(type: .system)
    private var discKeys: [Int] = []
    private var discGroups: [Int: [SongSummary]] = [:]

    var onOpenNowPlaying: (() -> Void)?

    init(
        kind: Kind,
        title: String,
        subtitle: String,
        representativeId: String?,
        songs: [SongSummary],
        playlistId: String? = nil,
        customCoverImage: UIImage? = nil,
        featuredPlaylist: FeaturedPlaylist? = nil
    ) {
        self.kind = kind
        self.pageTitle = title
        self.subtitleText = subtitle
        self.representativeId = representativeId
        self.songs = songs
        self.playlistId = playlistId
        self.customCoverImage = customCoverImage
        self.featuredPlaylist = featuredPlaylist
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private var useAZSections: Bool {
        return kind == .songs && sortMode == .titleAZ && songs.count > 15
    }

    private var useDiscSections: Bool {
        return kind == .album && discKeys.count > 1
    }

    private func rebuildDiscSections() {
        discGroups = [:]
        guard kind == .album else {
            discKeys = []
            return
        }
        let distinct = Set(songs.compactMap { ($0.disc_number ?? 0) > 0 ? $0.disc_number : nil })
        guard distinct.count > 1 else {
            discKeys = []
            return
        }
        for s in songs {
            let d = (s.disc_number ?? 0) > 0 ? s.disc_number! : 1
            discGroups[d, default: []].append(s)
        }
        discKeys = discGroups.keys.sorted()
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
        } else {
            if kind == .album {
                songs = SongSummary.sortAlbumTracks(songs)
                rebuildDiscSections()
                relatedAlbumItems = svc.relatedAlbums(forAlbumName: pageTitle, artist: subtitleText, songs: songs, limit: 10)
            } else if kind == .artist {
                artistAllSongs = svc.artistTopSongs(songs: songs, limit: songs.count)
                songs = Array(artistAllSongs.prefix(6))
                artistAlbumItems = svc.artistAlbums(artistName: pageTitle, songs: artistAllSongs)
                similarArtistItems = svc.similarArtists(to: pageTitle, songs: artistAllSongs, limit: 10)
            }
            if !songs.isEmpty {
                let dlBtn = UIBarButtonItem(image: TabIcons.offline(), style: .plain, target: self, action: #selector(onDownloadAll))
                navigationItem.rightBarButtonItem = dlBtn
            }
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
            if kind == .album && !relatedAlbumItems.isEmpty {
                tableView.tableFooterView = buildRelatedFooter()
            } else if kind == .artist {
                tableView.tableFooterView = buildArtistFooter()
            }
        }
        let lp = UILongPressGestureRecognizer(target: self, action: #selector(onLongPressRow(_:)))
        lp.minimumPressDuration = 0.42
        tableView.addGestureRecognizer(lp)
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(onChanged), name: .zmSongChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCacheUpdated), name: .zmCacheUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onLibraryUpdated), name: .zmLibraryUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onPersonalLibraryChanged), name: .zmPersonalLibraryChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onPlaylistsChanged), name: .zmPlaylistsChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
    }

    @objc private func onPlaylistsChanged() {
        if featuredPlaylist != nil {
            syncSaveLibButton(palette: theme.palette)
        }
    }

    @objc private func onCacheUpdated() {
        if kind == .songs && pageTitle == "Đã tải" {
            songs = svc.cachedSongs()
            rebuildSections()
        }
        tableView.reloadData()
    }

    @objc private func onLibraryUpdated() {
        if kind == .playlist && playlistId == nil && (pageTitle == "Yêu thích" || pageTitle == "Nhạc đã thích") {
            songs = svc.favoriteSongs()
            tableView.tableHeaderView = buildHeader()
        }
        tableView.reloadData()
    }

    @objc private func onPersonalLibraryChanged() {
        if kind == .album || kind == .artist {
            syncSaveLibButton(palette: theme.palette)
        }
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
        let targetSongs = (kind == .artist && !artistAllSongs.isEmpty) ? artistAllSongs : songs
        let missing = targetSongs.filter { !cache.isCached(videoId: $0.video_id) }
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
            if kind == .album && !relatedAlbumItems.isEmpty {
                tableView.tableFooterView = buildRelatedFooter()
            } else if kind == .artist {
                tableView.tableFooterView = buildArtistFooter()
            }
        }
        tableView.reloadData()
    }

    @objc private func onLongPressRow(_ gr: UILongPressGestureRecognizer) {
        guard gr.state == .began else { return }
        let pt = gr.location(in: tableView)
        guard let ip = tableView.indexPathForRow(at: pt),
              let s = song(at: ip) else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        presentSongActionSheet(from: self, song: s)
    }

    /// Redesigned Apple Music iOS 12 Album / Playlist / Artist Detail header:
    /// Side-by-side artwork + meta + dynamic height (ZERO clipping or overlap on multi-line titles!).
    private func buildHeader() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let header = UIView(frame: CGRect(x: 0, y: 0, width: w, height: 220))
        header.backgroundColor = .clear

        let artSize: CGFloat = 120
        let artWrap = UIView()
        artWrap.translatesAutoresizingMaskIntoConstraints = false
        artWrap.layer.shadowColor = UIColor.black.cgColor
        artWrap.layer.shadowOpacity = p.isDark ? 0.35 : 0.16
        artWrap.layer.shadowOffset = CGSize(width: 0, height: 5)
        artWrap.layer.shadowRadius = 10

        let art = UIImageView()
        art.translatesAutoresizingMaskIntoConstraints = false
        art.layer.cornerRadius = kind == .artist ? artSize * 0.5 : 8
        art.clipsToBounds = true
        art.contentMode = .scaleAspectFill
        art.backgroundColor = p.surface
        art.layer.borderWidth = 0.5
        art.layer.borderColor = UIColor(white: p.isDark ? 1.0 : 0.0, alpha: 0.08).cgColor
        if let custom = customCoverImage {
            art.image = custom
            art.contentMode = .scaleAspectFill
            if let fp = featuredPlaylist, !(fp.cover_url ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                svc.fetchFeaturedCover(for: fp) { [weak art] img in
                    art?.image = img
                }
            }
        } else if let fp = featuredPlaylist {
            art.image = EditorialCovers.cover(for: fp)
            art.contentMode = .scaleAspectFill
            if !(fp.cover_url ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                svc.fetchFeaturedCover(for: fp) { [weak art] img in
                    art?.image = img
                }
            }
        } else if let vid = representativeId {
            if kind == .artist {
                if let avatar = svc.cachedArtistAvatar(artistName: pageTitle) {
                    art.image = avatar
                } else {
                    if let placeholder = svc.cachedThumbnail(videoId: vid) { art.image = placeholder }
                    svc.fetchArtistAvatar(artistName: pageTitle, fallbackVideoId: vid) { [weak art] img in
                        if let img = img { art?.image = img }
                    }
                }
            } else if let cached = svc.cachedThumbnail(videoId: vid) {
                art.image = cached
            } else {
                svc.fetchThumbnail(videoId: vid) { img in art.image = img }
            }
        } else {
            art.contentMode = .center
            art.image = TabIcons.playlistCover()
            art.tintColor = p.subText
        }
        artWrap.addSubview(art)
        NSLayoutConstraint.activate([
            art.topAnchor.constraint(equalTo: artWrap.topAnchor),
            art.bottomAnchor.constraint(equalTo: artWrap.bottomAnchor),
            art.leadingAnchor.constraint(equalTo: artWrap.leadingAnchor),
            art.trailingAnchor.constraint(equalTo: artWrap.trailingAnchor),
            artWrap.widthAnchor.constraint(equalToConstant: artSize),
            artWrap.heightAnchor.constraint(equalToConstant: artSize)
        ])

        let titleLbl = UILabel()
        titleLbl.text = pageTitle
        titleLbl.textColor = p.text
        titleLbl.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        titleLbl.numberOfLines = 3
        titleLbl.lineBreakMode = .byTruncatingTail

        let artistLbl = UILabel()
        let hasArtistTarget = (kind == .album && svc.findArtist(named: subtitleText) != nil)
        artistLbl.text = hasArtistTarget ? "\(subtitleText) ›" : subtitleText
        artistLbl.textColor = p.accent
        artistLbl.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        artistLbl.numberOfLines = 2
        if hasArtistTarget {
            artistLbl.isUserInteractionEnabled = true
            artistLbl.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onTapHeaderArtist)))
        }

        let countMetaLbl = UILabel()
        let kindWord = kind == .album ? "Album" : (kind == .playlist ? "Playlist" : "Nghệ sĩ")
        var metaParts: [String] = [kindWord]
        if kind == .album {
            let topGenre = songs.compactMap { ($0.genre ?? "").isEmpty ? nil : $0.genre! }.first
            let maxYr = songs.reduce(0) { max($0, $1.year ?? 0) }
            if let g = topGenre { metaParts.append(g) }
            if maxYr > 0 { metaParts.append("\(maxYr)") }
        }
        let statSongs = (kind == .artist && !artistAllSongs.isEmpty) ? artistAllSongs : songs
        metaParts.append("\(statSongs.count) bài")
        metaParts.append(MusicPlayerService.formatTotalDuration(statSongs))
        countMetaLbl.text = metaParts.joined(separator: " · ")
        countMetaLbl.textColor = p.subText
        countMetaLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .regular)
        countMetaLbl.numberOfLines = 1

        let metaStack = UIStackView(arrangedSubviews: [titleLbl, artistLbl, countMetaLbl])
        metaStack.axis = .vertical
        metaStack.spacing = 4
        metaStack.alignment = .leading

        if kind == .album || kind == .artist || featuredPlaylist != nil {
            syncSaveLibButton(palette: p)
            saveLibBtn.removeTarget(nil, action: nil, for: .allEvents)
            saveLibBtn.addTarget(self, action: #selector(onToggleSaveLibrary), for: .touchUpInside)
            saveLibBtn.contentEdgeInsets = UIEdgeInsets(top: 5, left: 12, bottom: 5, right: 12)
            saveLibBtn.layer.cornerRadius = 13
            saveLibBtn.titleLabel?.font = UIFont.systemFont(ofSize: 12.5, weight: .semibold)
            metaStack.setCustomSpacing(8, after: countMetaLbl)
            if kind == .artist {
                let radioBtn = UIButton(type: .system)
                radioBtn.setTitle("♪ Đài nghệ sĩ", for: .normal)
                radioBtn.setTitleColor(p.accent, for: .normal)
                radioBtn.backgroundColor = p.surface
                radioBtn.layer.cornerRadius = 13
                radioBtn.contentEdgeInsets = UIEdgeInsets(top: 5, left: 11, bottom: 5, right: 11)
                radioBtn.titleLabel?.font = UIFont.systemFont(ofSize: 12.5, weight: .semibold)
                radioBtn.addTarget(self, action: #selector(onTapArtistRadio), for: .touchUpInside)
                let pillRow = UIStackView(arrangedSubviews: [saveLibBtn, radioBtn])
                pillRow.axis = .horizontal
                pillRow.spacing = 6
                metaStack.addArrangedSubview(pillRow)
            } else {
                metaStack.addArrangedSubview(saveLibBtn)
            }
        }

        saveLibBtn.enableSpringTap()
        let topRow = UIStackView(arrangedSubviews: [artWrap, metaStack])
        topRow.axis = .horizontal
        topRow.alignment = .center
        topRow.spacing = 18
        topRow.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(topRow)

        let playBtn = UIButton(type: .system)
        playBtn.setTitle("  ▶  Phát", for: .normal)
        playBtn.setTitleColor(p.accent, for: .normal)
        playBtn.backgroundColor = p.surface
        playBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
        playBtn.layer.cornerRadius = 9
        playBtn.heightAnchor.constraint(equalToConstant: 44).isActive = true
        playBtn.addTarget(self, action: #selector(onPlayAll), for: .touchUpInside)
        playBtn.enableSpringTap()

        let shufBtn = UIButton(type: .system)
        shufBtn.setTitle("  Trộn bài", for: .normal)
        shufBtn.setImage(PlayerIcons.shuffle().withRenderingMode(.alwaysTemplate), for: .normal)
        shufBtn.tintColor = p.accent
        shufBtn.setTitleColor(p.accent, for: .normal)
        shufBtn.backgroundColor = p.surface
        shufBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: .semibold)
        shufBtn.layer.cornerRadius = 9
        shufBtn.heightAnchor.constraint(equalToConstant: 44).isActive = true
        shufBtn.addTarget(self, action: #selector(onShufflePlay), for: .touchUpInside)
        shufBtn.enableSpringTap()

        let btnRow = UIStackView(arrangedSubviews: [playBtn, shufBtn])
        btnRow.axis = .horizontal
        btnRow.spacing = 12
        btnRow.distribution = .fillEqually
        btnRow.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(btnRow)

        let bottomLine = UIView()
        bottomLine.translatesAutoresizingMaskIntoConstraints = false
        bottomLine.backgroundColor = p.border
        header.addSubview(bottomLine)

        NSLayoutConstraint.activate([
            topRow.topAnchor.constraint(equalTo: header.topAnchor, constant: 16),
            topRow.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 18),
            topRow.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -18),

            btnRow.topAnchor.constraint(equalTo: topRow.bottomAnchor, constant: 20),
            btnRow.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 18),
            btnRow.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -18),

            bottomLine.topAnchor.constraint(equalTo: btnRow.bottomAnchor, constant: 14),
            bottomLine.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 18),
            bottomLine.trailingAnchor.constraint(equalTo: header.trailingAnchor),
            bottomLine.heightAnchor.constraint(equalToConstant: 0.5),
            bottomLine.bottomAnchor.constraint(equalTo: header.bottomAnchor)
        ])

        // Compute exact dynamic height so multi-line titles can NEVER collide with buttons!
        let targetSize = CGSize(width: w, height: UIView.layoutFittingCompressedSize.height)
        let fit = header.systemLayoutSizeFitting(targetSize, withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        header.frame = CGRect(x: 0, y: 0, width: w, height: ceil(max(196, fit.height)))
        return header
    }

    private func syncSaveLibButton(palette p: ThemePalette) {
        let saved: Bool
        if let fp = featuredPlaylist {
            saved = svc.isFeaturedPlaylistSaved(fp)
            saveLibBtn.setTitle(saved ? "✓ Đã lưu Playlist" : "+ Lưu vào Playlist", for: .normal)
        } else {
            saved = kind == .album ? svc.isAlbumSaved(pageTitle) : svc.isArtistSaved(pageTitle)
            if kind == .artist {
                saveLibBtn.setTitle(saved ? "✓ Đã lưu" : "+ Thư viện", for: .normal)
            } else {
                saveLibBtn.setTitle(saved ? "✓ Trong Thư viện" : "+ Thêm vào Thư viện", for: .normal)
            }
        }
        saveLibBtn.backgroundColor = saved ? p.accent.withAlphaComponent(0.14) : p.accent
        saveLibBtn.setTitleColor(saved ? p.accent : .white, for: .normal)
    }

    @objc private func onTapArtistRadio() {
        svc.startArtistRadio(artistName: pageTitle, songs: artistAllSongs.isEmpty ? songs : artistAllSongs)
        onOpenNowPlaying?()
    }

    @objc private func onToggleSaveLibrary() {
        if let fp = featuredPlaylist {
            svc.toggleSaveFeaturedPlaylist(fp)
        } else if kind == .album {
            svc.toggleSaveAlbum(pageTitle)
        } else if kind == .artist {
            svc.toggleSaveArtist(pageTitle)
        }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        UIView.animate(withDuration: 0.20, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.syncSaveLibButton(palette: self.theme.palette)
        }, completion: nil)
        saveLibBtn.zmPopBounce(scale: 1.12)
    }

    @objc private func onToggleExpandArtistSongs() {
        artistExpandedAll.toggle()
        songs = artistExpandedAll ? artistAllSongs : Array(artistAllSongs.prefix(6))
        tableView.tableFooterView = buildArtistFooter()
        tableView.reloadData()
    }

    private func buildArtistFooter() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let container = UIStackView()
        container.axis = .vertical
        container.spacing = 14
        container.layoutMargins = UIEdgeInsets(top: 8, left: 0, bottom: 20, right: 0)
        container.isLayoutMarginsRelativeArrangement = true

        if artistAllSongs.count > 6 {
            let toggleBtn = UIButton(type: .system)
            toggleBtn.setTitle(artistExpandedAll ? "Thu gọn" : "Xem tất cả \(artistAllSongs.count) bài hát ›", for: .normal)
            toggleBtn.setTitleColor(p.accent, for: .normal)
            toggleBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
            toggleBtn.contentHorizontalAlignment = .left
            toggleBtn.contentEdgeInsets = UIEdgeInsets(top: 4, left: 18, bottom: 4, right: 18)
            toggleBtn.addTarget(self, action: #selector(onToggleExpandArtistSongs), for: .touchUpInside)
            container.addArrangedSubview(toggleBtn)
        }

        if !artistAlbumItems.isEmpty {
            let sep = UIView()
            sep.backgroundColor = p.border
            sep.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
            let sepWrap = UIStackView(arrangedSubviews: [sep])
            sepWrap.layoutMargins = UIEdgeInsets(top: 4, left: 18, bottom: 0, right: 0)
            sepWrap.isLayoutMarginsRelativeArrangement = true
            container.addArrangedSubview(sepWrap)

            let hdr = UILabel()
            hdr.text = "Album & Single"
            hdr.textColor = p.text
            hdr.font = UIFont.systemFont(ofSize: 20, weight: .bold)
            let hdrWrap = UIStackView(arrangedSubviews: [hdr])
            hdrWrap.layoutMargins = UIEdgeInsets(top: 0, left: 18, bottom: 0, right: 18)
            hdrWrap.isLayoutMarginsRelativeArrangement = true
            container.addArrangedSubview(hdrWrap)

            let scroll = UIScrollView()
            scroll.showsHorizontalScrollIndicator = false
            scroll.contentInset = UIEdgeInsets(top: 0, left: 18, bottom: 0, right: 18)
            scroll.heightAnchor.constraint(equalToConstant: 170).isActive = true
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            scroll.addSubview(row)
            for (idx, alb) in artistAlbumItems.enumerated() {
                let yr = alb.songs.reduce(0) { max($0, $1.year ?? 0) }
                let sub = yr > 0 ? "\(yr) · \(alb.songs.count) bài" : "\(alb.songs.count) bài"
                let card = makeArtistSectionCard(title: alb.name, sub: sub, vid: alb.representativeId, circular: false, size: 122, palette: p)
                card.tag = idx
                card.addTarget(self, action: #selector(onTapArtistAlbum(_:)), for: .touchUpInside)
                row.addArrangedSubview(card)
            }
            NSLayoutConstraint.activate([
                row.topAnchor.constraint(equalTo: scroll.topAnchor),
                row.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
                row.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
                row.heightAnchor.constraint(equalTo: scroll.heightAnchor)
            ])
            container.addArrangedSubview(scroll)
        }

        if !similarArtistItems.isEmpty {
            let sep = UIView()
            sep.backgroundColor = p.border
            sep.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
            let sepWrap = UIStackView(arrangedSubviews: [sep])
            sepWrap.layoutMargins = UIEdgeInsets(top: 4, left: 18, bottom: 0, right: 0)
            sepWrap.isLayoutMarginsRelativeArrangement = true
            container.addArrangedSubview(sepWrap)

            let hdr = UILabel()
            hdr.text = "Có thể bạn sẽ thích"
            hdr.textColor = p.text
            hdr.font = UIFont.systemFont(ofSize: 20, weight: .bold)
            let hdrWrap = UIStackView(arrangedSubviews: [hdr])
            hdrWrap.layoutMargins = UIEdgeInsets(top: 0, left: 18, bottom: 0, right: 18)
            hdrWrap.isLayoutMarginsRelativeArrangement = true
            container.addArrangedSubview(hdrWrap)

            let scroll = UIScrollView()
            scroll.showsHorizontalScrollIndicator = false
            scroll.contentInset = UIEdgeInsets(top: 0, left: 18, bottom: 0, right: 18)
            scroll.heightAnchor.constraint(equalToConstant: 136).isActive = true
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            scroll.addSubview(row)
            for (idx, art) in similarArtistItems.enumerated() {
                let card = makeArtistSectionCard(title: art.name, sub: "\(art.songs.count) bài", vid: art.representativeId, circular: true, size: 88, palette: p)
                card.tag = idx
                card.addTarget(self, action: #selector(onTapSimilarArtist(_:)), for: .touchUpInside)
                row.addArrangedSubview(card)
            }
            NSLayoutConstraint.activate([
                row.topAnchor.constraint(equalTo: scroll.topAnchor),
                row.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
                row.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
                row.heightAnchor.constraint(equalTo: scroll.heightAnchor)
            ])
            container.addArrangedSubview(scroll)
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

    private func makeArtistSectionCard(title: String, sub: String, vid: String, circular: Bool, size: CGFloat, palette p: ThemePalette) -> UIButton {
        let btn = UIButton(type: .custom)
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.widthAnchor.constraint(equalToConstant: size).isActive = true
        btn.heightAnchor.constraint(equalToConstant: size + 42).isActive = true
        btn.enableSpringTap()
        let iv = UIImageView()
        iv.translatesAutoresizingMaskIntoConstraints = false
        iv.backgroundColor = p.surface
        iv.layer.cornerRadius = circular ? size * 0.5 : 7
        iv.clipsToBounds = true
        iv.contentMode = .scaleAspectFill
        iv.isUserInteractionEnabled = false
        if circular {
            if let avatar = svc.cachedArtistAvatar(artistName: title) {
                iv.image = avatar
            } else {
                if let placeholder = svc.cachedThumbnail(videoId: vid) { iv.image = placeholder }
                svc.fetchArtistAvatar(artistName: title, fallbackVideoId: vid) { [weak iv] img in
                    if let img = img { iv?.image = img }
                }
            }
        } else if let cached = svc.cachedThumbnail(videoId: vid) {
            iv.image = cached
        } else {
            svc.fetchThumbnail(videoId: vid) { img in iv.image = img }
        }
        let nLbl = UILabel()
        nLbl.translatesAutoresizingMaskIntoConstraints = false
        nLbl.text = title
        nLbl.textColor = p.text
        nLbl.textAlignment = circular ? .center : .left
        nLbl.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
        nLbl.numberOfLines = 1
        nLbl.isUserInteractionEnabled = false
        let sLbl = UILabel()
        sLbl.translatesAutoresizingMaskIntoConstraints = false
        sLbl.text = sub
        sLbl.textColor = p.subText
        sLbl.textAlignment = circular ? .center : .left
        sLbl.font = UIFont.systemFont(ofSize: 11.5)
        sLbl.numberOfLines = 1
        sLbl.isUserInteractionEnabled = false
        btn.addSubview(iv); btn.addSubview(nLbl); btn.addSubview(sLbl)
        NSLayoutConstraint.activate([
            iv.topAnchor.constraint(equalTo: btn.topAnchor),
            iv.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            iv.trailingAnchor.constraint(equalTo: btn.trailingAnchor),
            iv.heightAnchor.constraint(equalToConstant: size),
            nLbl.topAnchor.constraint(equalTo: iv.bottomAnchor, constant: 6),
            nLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            nLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor),
            sLbl.topAnchor.constraint(equalTo: nLbl.bottomAnchor, constant: 1),
            sLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            sLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor)
        ])
        return btn
    }

    @objc private func onTapArtistAlbum(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < artistAlbumItems.count else { return }
        let alb = artistAlbumItems[sender.tag]
        let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onTapSimilarArtist(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < similarArtistItems.count else { return }
        let art = similarArtistItems[sender.tag]
        let vc = MediaDetailViewController(kind: .artist, title: art.name, subtitle: "\(art.songs.count) bài hát", representativeId: art.representativeId, songs: art.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onTapHeaderArtist() {
        guard let art = svc.findArtist(named: subtitleText) else { return }
        let vc = MediaDetailViewController(kind: .artist, title: art.name, subtitle: "\(art.songs.count) bài hát", representativeId: art.representativeId, songs: art.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    private func buildRelatedFooter() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let footer = UIView(frame: CGRect(x: 0, y: 0, width: w, height: 242))
        footer.backgroundColor = .clear

        let sep = UIView()
        sep.translatesAutoresizingMaskIntoConstraints = false
        sep.backgroundColor = p.border
        footer.addSubview(sep)

        let titleLbl = UILabel()
        titleLbl.translatesAutoresizingMaskIntoConstraints = false
        titleLbl.text = "Có thể bạn sẽ thích"
        titleLbl.textColor = p.text
        titleLbl.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        footer.addSubview(titleLbl)

        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInset = UIEdgeInsets(top: 0, left: 18, bottom: 0, right: 18)
        footer.addSubview(scroll)

        let stack = UIStackView()
        stack.axis = .horizontal
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)

        for (idx, alb) in relatedAlbumItems.enumerated() {
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.widthAnchor.constraint(equalToConstant: 124).isActive = true
            card.heightAnchor.constraint(equalToConstant: 168).isActive = true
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
            aLbl.font = UIFont.systemFont(ofSize: 12)
            aLbl.numberOfLines = 1
            aLbl.isUserInteractionEnabled = false

            card.addSubview(iv)
            card.addSubview(nLbl)
            card.addSubview(aLbl)
            NSLayoutConstraint.activate([
                iv.topAnchor.constraint(equalTo: card.topAnchor),
                iv.leadingAnchor.constraint(equalTo: card.leadingAnchor),
                iv.trailingAnchor.constraint(equalTo: card.trailingAnchor),
                iv.heightAnchor.constraint(equalToConstant: 124),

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
            sep.topAnchor.constraint(equalTo: footer.topAnchor, constant: 14),
            sep.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 18),
            sep.trailingAnchor.constraint(equalTo: footer.trailingAnchor),
            sep.heightAnchor.constraint(equalToConstant: 0.5),

            titleLbl.topAnchor.constraint(equalTo: sep.bottomAnchor, constant: 16),
            titleLbl.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 18),
            titleLbl.trailingAnchor.constraint(equalTo: footer.trailingAnchor, constant: -18),

            scroll.topAnchor.constraint(equalTo: titleLbl.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: footer.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: footer.trailingAnchor),
            scroll.heightAnchor.constraint(equalToConstant: 170),

            stack.topAnchor.constraint(equalTo: scroll.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
            stack.heightAnchor.constraint(equalTo: scroll.heightAnchor)
        ])
        return footer
    }

    @objc private func onTapRelatedAlbum(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < relatedAlbumItems.count else { return }
        let alb = relatedAlbumItems[sender.tag]
        let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onPlayAll() {
        if kind == .album {
            svc.playAlbumTracks(songs, startAt: 0, albumName: pageTitle, shuffled: false)
            onOpenNowPlaying?()
            return
        }
        let targetSongs = (kind == .artist && !artistAllSongs.isEmpty) ? artistAllSongs : songs
        startSongs(targetSongs)
    }

    @objc private func onShufflePlay() {
        if kind == .album {
            svc.playAlbumTracks(songs, startAt: 0, albumName: pageTitle, shuffled: true)
            onOpenNowPlaying?()
            return
        }
        let targetSongs = (kind == .artist && !artistAllSongs.isEmpty) ? artistAllSongs : songs
        startSongs(targetSongs.shuffled())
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

    private func song(at indexPath: IndexPath) -> SongSummary? {
        if useAZSections {
            guard indexPath.section < sectionKeys.count,
                  let rows = groupedSongs[sectionKeys[indexPath.section]],
                  indexPath.row < rows.count else { return nil }
            return rows[indexPath.row]
        }
        if useDiscSections {
            guard indexPath.section < discKeys.count,
                  let rows = discGroups[discKeys[indexPath.section]],
                  indexPath.row < rows.count else { return nil }
            return rows[indexPath.row]
        }
        guard indexPath.row < songs.count else { return nil }
        return songs[indexPath.row]
    }

    func numberOfSections(in tableView: UITableView) -> Int {
        if useAZSections { return sectionKeys.count }
        if useDiscSections { return discKeys.count }
        return 1
    }

    func sectionIndexTitles(for tableView: UITableView) -> [String]? {
        return useAZSections ? sectionKeys : nil
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        return (useAZSections || useDiscSections || kind == .artist) ? 28 : 0
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        if useAZSections {
            return makeThemedSectionHeader(title: sectionKeys[section], palette: theme.palette)
        }
        if useDiscSections {
            return makeThemedSectionHeader(title: "Đĩa \(discKeys[section])", palette: theme.palette)
        }
        if kind == .artist {
            return makeThemedSectionHeader(title: artistExpandedAll ? "Tất cả bài hát" : "Bài hát nổi bật", palette: theme.palette)
        }
        return nil
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if useAZSections { return groupedSongs[sectionKeys[section]]?.count ?? 0 }
        if useDiscSections { return discGroups[discKeys[section]]?.count ?? 0 }
        return songs.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as? ArtworkSongCell,
              let s = song(at: indexPath) else {
            return UITableViewCell()
        }
        let isCur = (svc.currentSong?.video_id == s.video_id)
        cell.configure(
            song: s,
            palette: theme.palette,
            isCurrent: isCur,
            isCached: cache.isCached(videoId: s.video_id),
            trackNumber: kind == .album ? ((s.track_number ?? 0) > 0 ? s.track_number : indexPath.row + 1) : nil,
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
        guard let s = song(at: indexPath) else { return }
        if kind == .album, let idx = songs.firstIndex(where: { $0.video_id == s.video_id }) {
            svc.playAlbumTracks(songs, startAt: idx, albumName: pageTitle, shuffled: false)
        } else {
            svc.loadAndPlay(videoId: s.video_id)
        }
        onOpenNowPlaying?()
    }

    func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard let s = song(at: indexPath) else { return nil }
        let addAct = UIContextualAction(style: .normal, title: "Thêm chờ") { [weak self] _, _, done in
            self?.svc.addToQueue(s, playNext: false)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            done(true)
        }
        addAct.backgroundColor = theme.palette.accent
        let cfg = UISwipeActionsConfiguration(actions: [addAct])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }

    func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard let s = song(at: indexPath) else { return nil }
        let title: String
        if playlistId != nil {
            title = "Xóa"
        } else if cache.isCached(videoId: s.video_id) {
            title = "Xóa tải"
        } else {
            title = "Ẩn"
        }
        let delAct = UIContextualAction(style: .destructive, title: title) { [weak self] _, _, done in
            guard let self = self else { done(false); return }
            if let pid = self.playlistId {
                self.svc.removeSong(s.video_id, fromPlaylist: pid)
                if !self.useAZSections && indexPath.row < self.songs.count {
                    self.songs.remove(at: indexPath.row)
                    tableView.deleteRows(at: [indexPath], with: .automatic)
                } else {
                    tableView.reloadData()
                }
            } else if self.cache.isCached(videoId: s.video_id) {
                self.cache.removeCached(videoId: s.video_id)
                tableView.reloadRows(at: [indexPath], with: .fade)
            } else {
                self.svc.toggleDislike(s.video_id)
            }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            done(true)
        }
        let cfg = UISwipeActionsConfiguration(actions: [delAct])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }
}

/// Spotify-inspired Genre / Region Hub pushed from Search Browse Topics (V-Pop, K-Pop, US-UK, C-Pop, J-Pop, For You).
final class CategoryHubViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let langCode: String
    private let topicTitle: String
    private let accentColor: UIColor

    private let tableView = UITableView(frame: .zero, style: .plain)
    private var albums: [(name: String, artist: String, representativeId: String, songs: [SongSummary])] = []
    private var artists: [(name: String, representativeId: String, songs: [SongSummary])] = []
    private var songs: [SongSummary] = []

    var onOpenNowPlaying: (() -> Void)?

    init(langCode: String, title: String, accentColor: UIColor) {
        self.langCode = langCode
        self.topicTitle = title
        self.accentColor = accentColor
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = topicTitle
        albums = svc.categoryHubAlbums(langCode: langCode, limit: 12)
        artists = svc.categoryHubArtists(langCode: langCode, limit: 12)
        songs = svc.categoryHubSongs(langCode: langCode, limit: 30)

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

        tableView.tableHeaderView = buildHeader()
        let lp = UILongPressGestureRecognizer(target: self, action: #selector(onLongPressRow(_:)))
        lp.minimumPressDuration = 0.42
        tableView.addGestureRecognizer(lp)
        applyTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(onHubChanged), name: .zmSongChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onHubChanged), name: .zmCacheUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func onHubChanged() {
        tableView.reloadData()
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        tableView.tableHeaderView = buildHeader()
        tableView.reloadData()
    }

    private func buildHeader() -> UIView {
        let p = theme.palette
        let w = view.bounds.width > 100 ? view.bounds.width : UIScreen.main.bounds.width
        let container = UIStackView()
        container.axis = .vertical
        container.spacing = 14
        container.layoutMargins = UIEdgeInsets(top: 16, left: 0, bottom: 12, right: 0)
        container.isLayoutMarginsRelativeArrangement = true

        // Banner strip with topic title + "Phát Đài" CTA
        let banner = UIView()
        banner.translatesAutoresizingMaskIntoConstraints = false
        banner.backgroundColor = accentColor
        banner.layer.cornerRadius = 12
        let bTitle = UILabel()
        bTitle.translatesAutoresizingMaskIntoConstraints = false
        bTitle.text = topicTitle
        bTitle.textColor = .white
        bTitle.font = UIFont.systemFont(ofSize: 26, weight: .bold)

        let bSub = UILabel()
        bSub.translatesAutoresizingMaskIntoConstraints = false
        bSub.text = "\(songs.count) gợi ý · \(albums.count) album · \(artists.count) nghệ sĩ"
        bSub.textColor = UIColor(white: 1.0, alpha: 0.86)
        bSub.font = UIFont.systemFont(ofSize: 12.5, weight: .medium)

        let playRadio = UIButton(type: .system)
        playRadio.translatesAutoresizingMaskIntoConstraints = false
        playRadio.setTitle("▶ Phát Đài", for: .normal)
        playRadio.setTitleColor(accentColor, for: .normal)
        playRadio.backgroundColor = .white
        playRadio.titleLabel?.font = UIFont.systemFont(ofSize: 13.5, weight: .bold)
        playRadio.layer.cornerRadius = 17
        playRadio.contentEdgeInsets = UIEdgeInsets(top: 7, left: 14, bottom: 7, right: 14)
        playRadio.addTarget(self, action: #selector(onPlayStation), for: .touchUpInside)
        playRadio.enableSpringTap()

        banner.addSubview(bTitle)
        banner.addSubview(bSub)
        banner.addSubview(playRadio)
        NSLayoutConstraint.activate([
            banner.heightAnchor.constraint(equalToConstant: 100),
            bTitle.topAnchor.constraint(equalTo: banner.topAnchor, constant: 18),
            bTitle.leadingAnchor.constraint(equalTo: banner.leadingAnchor, constant: 18),
            bSub.topAnchor.constraint(equalTo: bTitle.bottomAnchor, constant: 4),
            bSub.leadingAnchor.constraint(equalTo: banner.leadingAnchor, constant: 18),
            playRadio.trailingAnchor.constraint(equalTo: banner.trailingAnchor, constant: -16),
            playRadio.centerYAnchor.constraint(equalTo: banner.centerYAnchor)
        ])
        let bannerWrap = UIStackView(arrangedSubviews: [banner])
        bannerWrap.layoutMargins = UIEdgeInsets(top: 0, left: 16, bottom: 0, right: 16)
        bannerWrap.isLayoutMarginsRelativeArrangement = true
        container.addArrangedSubview(bannerWrap)

        if !albums.isEmpty {
            container.addArrangedSubview(makeHeaderText("Album nổi bật", palette: p))
            let scroll = makeHScroll()
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            scroll.addSubview(row)
            for (idx, alb) in albums.enumerated() {
                let card = makeCard(title: alb.name, sub: alb.artist, vid: alb.representativeId, circular: false, palette: p)
                card.tag = idx
                card.addTarget(self, action: #selector(onTapAlbum(_:)), for: .touchUpInside)
                row.addArrangedSubview(card)
            }
            NSLayoutConstraint.activate([
                scroll.heightAnchor.constraint(equalToConstant: 166),
                row.topAnchor.constraint(equalTo: scroll.topAnchor),
                row.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
                row.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
                row.heightAnchor.constraint(equalTo: scroll.heightAnchor)
            ])
            container.addArrangedSubview(scroll)
        }

        if !artists.isEmpty {
            container.addArrangedSubview(makeHeaderText("Nghệ sĩ tiêu biểu", palette: p))
            let scroll = makeHScroll()
            let row = UIStackView()
            row.axis = .horizontal
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            scroll.addSubview(row)
            for (idx, art) in artists.enumerated() {
                let card = makeCard(title: art.name, sub: "\(art.songs.count) bài", vid: art.representativeId, circular: true, palette: p, size: 88)
                card.tag = idx
                card.addTarget(self, action: #selector(onTapArtist(_:)), for: .touchUpInside)
                row.addArrangedSubview(card)
            }
            NSLayoutConstraint.activate([
                scroll.heightAnchor.constraint(equalToConstant: 132),
                row.topAnchor.constraint(equalTo: scroll.topAnchor),
                row.bottomAnchor.constraint(equalTo: scroll.bottomAnchor),
                row.leadingAnchor.constraint(equalTo: scroll.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: scroll.trailingAnchor),
                row.heightAnchor.constraint(equalTo: scroll.heightAnchor)
            ])
            container.addArrangedSubview(scroll)
        }

        container.addArrangedSubview(makeHeaderText("Bài hát nên nghe", palette: p))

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

    private func makeHeaderText(_ text: String, palette p: ThemePalette) -> UIView {
        let lbl = UILabel()
        lbl.text = text
        lbl.textColor = p.text
        lbl.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        let box = UIStackView(arrangedSubviews: [lbl])
        box.layoutMargins = UIEdgeInsets(top: 4, left: 16, bottom: 0, right: 16)
        box.isLayoutMarginsRelativeArrangement = true
        return box
    }

    private func makeHScroll() -> UIScrollView {
        let s = UIScrollView()
        s.translatesAutoresizingMaskIntoConstraints = false
        s.showsHorizontalScrollIndicator = false
        s.contentInset = UIEdgeInsets(top: 0, left: 16, bottom: 0, right: 16)
        return s
    }

    private func makeCard(title: String, sub: String, vid: String, circular: Bool, palette p: ThemePalette, size: CGFloat = 122) -> UIButton {
        let btn = UIButton(type: .custom)
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.widthAnchor.constraint(equalToConstant: size).isActive = true
        btn.heightAnchor.constraint(equalToConstant: size + 42).isActive = true
        btn.enableSpringTap()

        let iv = UIImageView()
        iv.translatesAutoresizingMaskIntoConstraints = false
        iv.backgroundColor = p.surface
        iv.layer.cornerRadius = circular ? size * 0.5 : 8
        iv.clipsToBounds = true
        iv.contentMode = .scaleAspectFill
        iv.isUserInteractionEnabled = false
        if let cached = svc.cachedThumbnail(videoId: vid) {
            iv.image = cached
        } else {
            svc.fetchThumbnail(videoId: vid) { img in iv.image = img }
        }

        let tLbl = UILabel()
        tLbl.translatesAutoresizingMaskIntoConstraints = false
        tLbl.text = title
        tLbl.textColor = p.text
        tLbl.textAlignment = circular ? .center : .left
        tLbl.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
        tLbl.numberOfLines = 1
        tLbl.isUserInteractionEnabled = false

        let sLbl = UILabel()
        sLbl.translatesAutoresizingMaskIntoConstraints = false
        sLbl.text = sub
        sLbl.textColor = p.subText
        sLbl.textAlignment = circular ? .center : .left
        sLbl.font = UIFont.systemFont(ofSize: 11.5)
        sLbl.numberOfLines = 1
        sLbl.isUserInteractionEnabled = false

        btn.addSubview(iv)
        btn.addSubview(tLbl)
        btn.addSubview(sLbl)
        NSLayoutConstraint.activate([
            iv.topAnchor.constraint(equalTo: btn.topAnchor),
            iv.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            iv.trailingAnchor.constraint(equalTo: btn.trailingAnchor),
            iv.heightAnchor.constraint(equalToConstant: size),

            tLbl.topAnchor.constraint(equalTo: iv.bottomAnchor, constant: 6),
            tLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            tLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor),

            sLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 1),
            sLbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor),
            sLbl.trailingAnchor.constraint(equalTo: btn.trailingAnchor)
        ])
        return btn
    }

    @objc private func onPlayStation() {
        svc.startCategoryStation(langCode: langCode, label: topicTitle)
        onOpenNowPlaying?()
    }

    @objc private func onTapAlbum(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < albums.count else { return }
        let alb = albums[sender.tag]
        let vc = MediaDetailViewController(kind: .album, title: alb.name, subtitle: alb.artist, representativeId: alb.representativeId, songs: alb.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onTapArtist(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < artists.count else { return }
        let art = artists[sender.tag]
        let vc = MediaDetailViewController(kind: .artist, title: art.name, subtitle: "\(art.songs.count) bài hát", representativeId: art.representativeId, songs: art.songs)
        vc.onOpenNowPlaying = onOpenNowPlaying
        navigationController?.pushViewController(vc, animated: true)
    }

    @objc private func onLongPressRow(_ gr: UILongPressGestureRecognizer) {
        guard gr.state == .began,
              let ip = tableView.indexPathForRow(at: gr.location(in: tableView)) else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        presentSongActionSheet(from: self, song: songs[ip.row])
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { return songs.count }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as? ArtworkSongCell else {
            return UITableViewCell()
        }
        let s = songs[indexPath.row]
        cell.configure(song: s, palette: theme.palette, isCurrent: svc.currentSong?.video_id == s.video_id, isCached: cache.isCached(videoId: s.video_id), showArtwork: true)
        cell.onTapMore = { [weak self] in
            guard let self = self else { return }
            presentSongActionSheet(from: self, song: s)
        }
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard indexPath.row < songs.count else { return }
        svc.loadAndPlay(videoId: songs[indexPath.row].video_id)
        onOpenNowPlaying?()
    }

    func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard indexPath.row < songs.count else { return nil }
        let s = songs[indexPath.row]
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
        guard indexPath.row < songs.count else { return nil }
        let s = songs[indexPath.row]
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
