import UIKit

/// Authentic Apple Music iOS 12 long-press / `...` action sheet:
/// Frosted rounded card with artwork preview header (tap artwork to play),
/// crisp `#FA243C` rows with right-aligned icons, split Love / Dislike row,
/// and detached rounded Cancel button.
final class AppleMusicActionSheetViewController: UIViewController {
    private let song: SongSummary
    private let theme = ThemeManager.shared
    private let svc = MusicPlayerService.shared
    private let cache = CacheManager.shared
    private weak var hostPresenter: UIViewController?
    private let onPlayNow: (() -> Void)?

    private let dimView = UIView()
    private let stackWrap = UIStackView()
    private let sheetCard = UIView()
    private let cancelBtn = UIButton(type: .system)
    private let artView = UIImageView()

    private var shownBottomConstraint: NSLayoutConstraint?
    private var hiddenBottomConstraint: NSLayoutConstraint?

    init(song: SongSummary, presenter: UIViewController, onPlayNow: (() -> Void)? = nil) {
        self.song = song
        self.hostPresenter = presenter
        self.onPlayNow = onPlayNow
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .overFullScreen
        modalTransitionStyle = .crossDissolve
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        let p = theme.palette

        dimView.translatesAutoresizingMaskIntoConstraints = false
        dimView.backgroundColor = UIColor(white: 0.0, alpha: 0.40)
        dimView.alpha = 0
        dimView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onDismiss)))
        view.addSubview(dimView)

        stackWrap.axis = .vertical
        stackWrap.spacing = 10
        stackWrap.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stackWrap)

        // Main rounded card
        sheetCard.layer.cornerRadius = 13
        sheetCard.clipsToBounds = true
        let blur = UIVisualEffectView(effect: UIBlurEffect(style: p.isDark ? .dark : .extraLight))
        blur.translatesAutoresizingMaskIntoConstraints = false
        sheetCard.addSubview(blur)
        NSLayoutConstraint.activate([
            blur.topAnchor.constraint(equalTo: sheetCard.topAnchor),
            blur.bottomAnchor.constraint(equalTo: sheetCard.bottomAnchor),
            blur.leadingAnchor.constraint(equalTo: sheetCard.leadingAnchor),
            blur.trailingAnchor.constraint(equalTo: sheetCard.trailingAnchor)
        ])
        sheetCard.backgroundColor = p.isDark
            ? UIColor(red: 0.14, green: 0.14, blue: 0.16, alpha: 0.88)
            : UIColor(white: 1.0, alpha: 0.88)

        let cardStack = UIStackView()
        cardStack.axis = .vertical
        cardStack.translatesAutoresizingMaskIntoConstraints = false
        sheetCard.addSubview(cardStack)
        NSLayoutConstraint.activate([
            cardStack.topAnchor.constraint(equalTo: sheetCard.topAnchor),
            cardStack.bottomAnchor.constraint(equalTo: sheetCard.bottomAnchor),
            cardStack.leadingAnchor.constraint(equalTo: sheetCard.leadingAnchor),
            cardStack.trailingAnchor.constraint(equalTo: sheetCard.trailingAnchor)
        ])

        // 1. Song preview header (matches Apple Music iOS 12 sheet)
        cardStack.addArrangedSubview(buildPreviewHeader(palette: p))
        cardStack.addArrangedSubview(makeDivider(palette: p))

        // 2. Action rows
        let isCached = cache.isCached(videoId: song.video_id)
        cardStack.addArrangedSubview(makeActionRow(
            title: isCached ? "Xóa bản tải offline" : "Tải về máy",
            icon: TabIcons.offline(),
            palette: p,
            action: #selector(onToggleOffline)
        ))
        cardStack.addArrangedSubview(makeDivider(palette: p))

        cardStack.addArrangedSubview(makeActionRow(
            title: "Thêm vào Playlist...",
            icon: TabIcons.playlistCover(),
            palette: p,
            action: #selector(onAddPlaylist)
        ))
        cardStack.addArrangedSubview(makeDivider(palette: p))

        cardStack.addArrangedSubview(makeActionRow(
            title: "Phát kế tiếp",
            icon: PlayerIcons.next(),
            palette: p,
            action: #selector(onPlayNext)
        ))
        cardStack.addArrangedSubview(makeDivider(palette: p))

        cardStack.addArrangedSubview(makeActionRow(
            title: "Thêm vào hàng chờ",
            icon: TabIcons.queueInfinity(),
            palette: p,
            action: #selector(onAddQueue)
        ))
        cardStack.addArrangedSubview(makeDivider(palette: p))

        if svc.findArtist(named: song.displayArtist) != nil {
            cardStack.addArrangedSubview(makeActionRow(
                title: "Xem nghệ sĩ",
                icon: TabIcons.artist(),
                palette: p,
                action: #selector(onOpenArtist)
            ))
            cardStack.addArrangedSubview(makeDivider(palette: p))
        }

        // 3. Split Favorite | Hide row (concise Spotify-style labels)
        cardStack.addArrangedSubview(buildLoveDislikeRow(palette: p))

        // 4. Detached Cancel button
        cancelBtn.setTitle("Hủy", for: .normal)
        cancelBtn.setTitleColor(p.accent, for: .normal)
        cancelBtn.titleLabel?.font = UIFont.systemFont(ofSize: 20, weight: .semibold)
        cancelBtn.backgroundColor = p.isDark
            ? UIColor(red: 0.16, green: 0.16, blue: 0.18, alpha: 0.96)
            : UIColor(white: 1.0, alpha: 0.96)
        cancelBtn.layer.cornerRadius = 13
        cancelBtn.heightAnchor.constraint(equalToConstant: 54).isActive = true
        cancelBtn.addTarget(self, action: #selector(onDismiss), for: .touchUpInside)
        cancelBtn.enableSpringTap()

        stackWrap.addArrangedSubview(sheetCard)
        stackWrap.addArrangedSubview(cancelBtn)

        let guide = view.safeAreaLayoutGuide
        let shown = stackWrap.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -10)
        let hidden = stackWrap.topAnchor.constraint(equalTo: view.bottomAnchor, constant: 12)
        shownBottomConstraint = shown
        hiddenBottomConstraint = hidden

        NSLayoutConstraint.activate([
            dimView.topAnchor.constraint(equalTo: view.topAnchor),
            dimView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            dimView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            dimView.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            stackWrap.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            stackWrap.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
            hidden
        ])
        stackWrap.transform = CGAffineTransform(scaleX: 0.96, y: 0.96)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        hiddenBottomConstraint?.isActive = false
        shownBottomConstraint?.isActive = true
        UIView.animate(withDuration: 0.32, delay: 0, usingSpringWithDamping: 0.86, initialSpringVelocity: 0.4, options: [.curveEaseOut, .allowUserInteraction], animations: {
            self.dimView.alpha = 1
            self.stackWrap.transform = .identity
            self.view.layoutIfNeeded()
        }, completion: nil)
    }

    private func buildPreviewHeader(palette p: ThemePalette) -> UIView {
        let wrap = UIView()
        wrap.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onTapPlayHeader)))

        artView.translatesAutoresizingMaskIntoConstraints = false
        artView.layer.cornerRadius = 8
        artView.clipsToBounds = true
        artView.contentMode = .scaleAspectFill
        artView.backgroundColor = p.surface
        if let cached = svc.cachedThumbnail(videoId: song.video_id) {
            artView.image = cached
        } else {
            svc.fetchThumbnail(videoId: song.video_id) { [weak self] img in
                self?.artView.image = img
            }
        }

        let playOverlay = UIImageView(image: PlayerIcons.play())
        playOverlay.translatesAutoresizingMaskIntoConstraints = false
        playOverlay.tintColor = .white
        playOverlay.backgroundColor = UIColor(white: 0.0, alpha: 0.42)
        playOverlay.layer.cornerRadius = 15
        playOverlay.clipsToBounds = true
        playOverlay.contentMode = .center

        let tLbl = UILabel()
        tLbl.text = song.displayTitle
        tLbl.textColor = p.text
        tLbl.font = UIFont.systemFont(ofSize: 17, weight: .bold)
        tLbl.numberOfLines = 2

        let aLbl = UILabel()
        aLbl.text = song.displayArtist
        aLbl.textColor = p.text.withAlphaComponent(0.85)
        aLbl.font = UIFont.systemFont(ofSize: 14.5, weight: .regular)
        aLbl.numberOfLines = 1

        let mLbl = UILabel()
        let alb = song.displayAlbum
        let dur = (song.duration ?? 0) > 0 ? MusicPlayerService.formatTime(song.duration ?? 0) : ""
        mLbl.text = [alb.isEmpty ? nil : alb, dur.isEmpty ? nil : dur].compactMap { $0 }.joined(separator: " · ")
        mLbl.textColor = p.subText
        mLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .regular)
        mLbl.numberOfLines = 1

        let textCol = UIStackView(arrangedSubviews: [tLbl, aLbl, mLbl])
        textCol.axis = .vertical
        textCol.spacing = 2

        let chev = UILabel()
        chev.text = "›"
        chev.textColor = p.subText.withAlphaComponent(0.6)
        chev.font = UIFont.systemFont(ofSize: 22, weight: .light)
        chev.setContentHuggingPriority(.required, for: .horizontal)

        let row = UIStackView(arrangedSubviews: [artView, textCol, chev])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 12
        row.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(row)
        artView.addSubview(playOverlay)

        NSLayoutConstraint.activate([
            artView.widthAnchor.constraint(equalToConstant: 62),
            artView.heightAnchor.constraint(equalToConstant: 62),

            playOverlay.centerXAnchor.constraint(equalTo: artView.centerXAnchor),
            playOverlay.centerYAnchor.constraint(equalTo: artView.centerYAnchor),
            playOverlay.widthAnchor.constraint(equalToConstant: 30),
            playOverlay.heightAnchor.constraint(equalToConstant: 30),

            row.topAnchor.constraint(equalTo: wrap.topAnchor, constant: 14),
            row.bottomAnchor.constraint(equalTo: wrap.bottomAnchor, constant: -14),
            row.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -14)
        ])
        return wrap
    }

    private func makeActionRow(title: String, icon: UIImage?, palette p: ThemePalette, action: Selector) -> UIButton {
        let btn = UIButton(type: .system)
        btn.heightAnchor.constraint(equalToConstant: 52).isActive = true
        btn.addTarget(self, action: action, for: .touchUpInside)
        btn.enableSpringTap()

        let lbl = UILabel()
        lbl.translatesAutoresizingMaskIntoConstraints = false
        lbl.text = title
        lbl.textColor = p.accent
        lbl.font = UIFont.systemFont(ofSize: 19, weight: .regular)
        lbl.isUserInteractionEnabled = false

        let iv = UIImageView(image: icon?.withRenderingMode(.alwaysTemplate))
        iv.translatesAutoresizingMaskIntoConstraints = false
        iv.tintColor = p.accent
        iv.contentMode = .scaleAspectFit
        iv.isUserInteractionEnabled = false

        btn.addSubview(lbl)
        btn.addSubview(iv)
        NSLayoutConstraint.activate([
            lbl.leadingAnchor.constraint(equalTo: btn.leadingAnchor, constant: 18),
            lbl.centerYAnchor.constraint(equalTo: btn.centerYAnchor),

            iv.trailingAnchor.constraint(equalTo: btn.trailingAnchor, constant: -18),
            iv.centerYAnchor.constraint(equalTo: btn.centerYAnchor),
            iv.widthAnchor.constraint(equalToConstant: 22),
            iv.heightAnchor.constraint(equalToConstant: 22),

            lbl.trailingAnchor.constraint(lessThanOrEqualTo: iv.leadingAnchor, constant: -12)
        ])
        return btn
    }

    private func buildLoveDislikeRow(palette p: ThemePalette) -> UIView {
        let isFav = svc.isFavorite(song.video_id)
        let isDis = svc.isDisliked(song.video_id)

        let loveBtn = UIButton(type: .system)
        loveBtn.setImage((isFav ? TabIcons.heartFill() : TabIcons.heartOutline()).withRenderingMode(.alwaysTemplate), for: .normal)
        loveBtn.setTitle(isFav ? "  Đã thích" : "  Thích", for: .normal)
        loveBtn.setTitleColor(p.accent, for: .normal)
        loveBtn.tintColor = p.accent
        loveBtn.titleLabel?.font = UIFont.systemFont(ofSize: 18, weight: isFav ? .semibold : .regular)
        loveBtn.backgroundColor = isFav ? p.accent.withAlphaComponent(0.10) : .clear
        loveBtn.addTarget(self, action: #selector(onLove), for: .touchUpInside)

        let disBtn = UIButton(type: .system)
        disBtn.setTitle(isDis ? "⊘  Đã ẩn" : "⊘  Không phát bài này", for: .normal)
        disBtn.setTitleColor(p.accent, for: .normal)
        disBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15.5, weight: isDis ? .semibold : .regular)
        disBtn.backgroundColor = isDis ? p.accent.withAlphaComponent(0.10) : .clear
        disBtn.addTarget(self, action: #selector(onDislike), for: .touchUpInside)

        let sep = UIView()
        sep.backgroundColor = p.border
        sep.widthAnchor.constraint(equalToConstant: 0.5).isActive = true

        let row = UIStackView(arrangedSubviews: [loveBtn, sep, disBtn])
        row.axis = .horizontal
        row.heightAnchor.constraint(equalToConstant: 52).isActive = true
        loveBtn.widthAnchor.constraint(equalTo: disBtn.widthAnchor).isActive = true
        return row
    }

    private func makeDivider(palette p: ThemePalette) -> UIView {
        let v = UIView()
        v.backgroundColor = p.border.withAlphaComponent(0.8)
        v.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
        return v
    }

    private func closeSheet(then completion: (() -> Void)? = nil) {
        shownBottomConstraint?.isActive = false
        hiddenBottomConstraint?.isActive = true
        UIView.animate(withDuration: 0.20, delay: 0, options: [.curveEaseIn], animations: {
            self.dimView.alpha = 0
            self.stackWrap.transform = CGAffineTransform(scaleX: 0.97, y: 0.97)
            self.view.layoutIfNeeded()
        }, completion: { _ in
            self.dismiss(animated: false) {
                completion?()
            }
        })
    }

    @objc private func onDismiss() { closeSheet() }

    @objc private func onTapPlayHeader() {
        closeSheet { [weak self] in
            guard let self = self else { return }
            self.svc.loadAndPlay(videoId: self.song.video_id)
            if let cb = self.onPlayNow {
                cb()
            } else if let tabs = UIApplication.shared.keyWindow?.rootViewController as? MainTabBarController {
                tabs.presentNowPlaying()
            }
        }
    }

    @objc private func onPlayNext() {
        svc.addToQueue(song, playNext: true)
        closeSheet()
    }

    @objc private func onAddQueue() {
        svc.addToQueue(song, playNext: false)
        closeSheet()
    }

    @objc private func onOpenArtist() {
        let host = hostPresenter
        let artName = song.displayArtist
        closeSheet {
            guard let host = host,
                  let artist = MusicPlayerService.shared.findArtist(named: artName),
                  let nav = host.navigationController ?? ((host as? MainTabBarController)?.selectedViewController as? UINavigationController) else { return }
            let vc = MediaDetailViewController(kind: .artist, title: artist.name, subtitle: "\(artist.songs.count) bài hát", representativeId: artist.representativeId, songs: artist.songs)
            vc.onOpenNowPlaying = {
                (UIApplication.shared.keyWindow?.rootViewController as? MainTabBarController)?.presentNowPlaying()
            }
            nav.setNavigationBarHidden(false, animated: false)
            nav.pushViewController(vc, animated: true)
        }
    }

    @objc private func onLove() {
        svc.toggleFavorite(song.video_id)
        closeSheet()
    }

    @objc private func onDislike() {
        svc.toggleDislike(song.video_id)
        closeSheet()
    }

    @objc private func onAddPlaylist() {
        let host = hostPresenter
        let vid = song.video_id
        closeSheet {
            if let host = host {
                presentPlaylistPicker(from: host, videoId: vid)
            }
        }
    }

    @objc private func onToggleOffline() {
        let host = hostPresenter
        let targetSong = song
        let wasCached = cache.isCached(videoId: targetSong.video_id)
        closeSheet {
            if wasCached {
                CacheManager.shared.removeCached(videoId: targetSong.video_id)
            } else {
                MusicPlayerService.shared.downloadSongOffline(targetSong) { ok in
                    guard let host = host else { return }
                    let alert = UIAlertController(
                        title: ok ? "Đã tải offline" : "Tải thất bại",
                        message: ok ? "\(targetSong.displayTitle) đã lưu trên máy." : "Không tải được bài này. Thử lại sau.",
                        preferredStyle: .alert
                    )
                    alert.addAction(UIAlertAction(title: "OK", style: .default))
                    host.present(alert, animated: true)
                }
            }
        }
    }
}
