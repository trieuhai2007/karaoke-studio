import UIKit

/// Bespoke dark frosted-glass bottom sheet for the Now Playing `...` menu.
/// Combines Vinyl-Peek header (SoundCloud), 3-tile quick actions (YT Music / Apple Music),
/// and clean grouped status-pill rows (Spotify / iOS 2026) — 100% iOS 12.0+ UIKit.
final class NowPlayingMenuViewController: UIViewController {
    private let song: SongDetail
    private let artworkImage: UIImage?
    private weak var hostVC: UIViewController?
    private let onOpenArtist: () -> Void
    private let onShowSleepTimer: () -> Void
    private let onSyncBottomIcons: () -> Void
    private let onSyncLyrics: () -> Void

    private let svc = MusicPlayerService.shared
    private let cache = CacheManager.shared
    private let theme = ThemeManager.shared

    private let dimView = UIView()
    private let sheet = UIView()
    private let handle = UIView()
    private let scrollView = UIScrollView()
    private let contentStack = UIStackView()

    private let favBtn = UIButton(type: .system)
    private let instTile = UIButton(type: .custom)
    private let instTileIcon = UIImageView()
    private let instTileLabel = UILabel()

    private var shownBottomConstraint: NSLayoutConstraint?
    private var hiddenBottomConstraint: NSLayoutConstraint?

    init(
        song: SongDetail,
        artwork: UIImage?,
        host: UIViewController,
        onOpenArtist: @escaping () -> Void,
        onShowSleepTimer: @escaping () -> Void,
        onSyncBottomIcons: @escaping () -> Void,
        onSyncLyrics: @escaping () -> Void
    ) {
        self.song = song
        self.artworkImage = artwork
        self.hostVC = host
        self.onOpenArtist = onOpenArtist
        self.onShowSleepTimer = onShowSleepTimer
        self.onSyncBottomIcons = onSyncBottomIcons
        self.onSyncLyrics = onSyncLyrics
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .overFullScreen
        modalTransitionStyle = .crossDissolve
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()

        dimView.backgroundColor = UIColor(white: 0.0, alpha: 0.50)
        dimView.alpha = 0
        dimView.translatesAutoresizingMaskIntoConstraints = false
        dimView.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onDismiss)))
        view.addSubview(dimView)

        sheet.translatesAutoresizingMaskIntoConstraints = false
        sheet.layer.cornerRadius = 22
        sheet.clipsToBounds = true
        sheet.layer.borderWidth = 0.5
        sheet.layer.borderColor = UIColor(white: 1.0, alpha: 0.16).cgColor
        sheet.backgroundColor = UIColor(red: 0.09, green: 0.09, blue: 0.11, alpha: 0.80)

        let blur = UIVisualEffectView(effect: UIBlurEffect(style: .dark))
        blur.translatesAutoresizingMaskIntoConstraints = false
        sheet.addSubview(blur)
        NSLayoutConstraint.activate([
            blur.topAnchor.constraint(equalTo: sheet.topAnchor),
            blur.bottomAnchor.constraint(equalTo: sheet.bottomAnchor),
            blur.leadingAnchor.constraint(equalTo: sheet.leadingAnchor),
            blur.trailingAnchor.constraint(equalTo: sheet.trailingAnchor)
        ])

        handle.backgroundColor = UIColor(white: 1.0, alpha: 0.30)
        handle.layer.cornerRadius = 2.25
        handle.translatesAutoresizingMaskIntoConstraints = false
        sheet.addSubview(handle)

        let pan = UIPanGestureRecognizer(target: self, action: #selector(onPan(_:)))
        sheet.addGestureRecognizer(pan)

        scrollView.showsVerticalScrollIndicator = false
        scrollView.alwaysBounceVertical = false
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        sheet.addSubview(scrollView)

        contentStack.axis = .vertical
        contentStack.spacing = 12
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(contentStack)

        view.addSubview(sheet)

        let guide = view.safeAreaLayoutGuide
        let shown = sheet.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -10)
        let hidden = sheet.topAnchor.constraint(equalTo: view.bottomAnchor, constant: 16)
        shownBottomConstraint = shown
        hiddenBottomConstraint = hidden

        let maxSheetH = view.heightAnchor.constraint(lessThanOrEqualTo: view.heightAnchor, multiplier: 0.80)
        let preferredH = sheet.heightAnchor.constraint(lessThanOrEqualToConstant: min(620, UIScreen.main.bounds.height * 0.80))

        NSLayoutConstraint.activate([
            dimView.topAnchor.constraint(equalTo: view.topAnchor),
            dimView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            dimView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            dimView.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            sheet.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            sheet.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
            hidden,
            maxSheetH,
            preferredH,

            handle.topAnchor.constraint(equalTo: sheet.topAnchor, constant: 9),
            handle.centerXAnchor.constraint(equalTo: sheet.centerXAnchor),
            handle.widthAnchor.constraint(equalToConstant: 38),
            handle.heightAnchor.constraint(equalToConstant: 4.5),

            scrollView.topAnchor.constraint(equalTo: handle.bottomAnchor, constant: 10),
            scrollView.leadingAnchor.constraint(equalTo: sheet.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: sheet.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: sheet.bottomAnchor, constant: -14),

            contentStack.topAnchor.constraint(equalTo: scrollView.topAnchor),
            contentStack.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor, constant: 14),
            contentStack.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor, constant: -14),
            contentStack.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor),
            contentStack.widthAnchor.constraint(equalTo: scrollView.widthAnchor, constant: -28)
        ])

        buildContent()

        // Match scroll height to content (clamped by sheet max height)
        let hConstraint = scrollView.heightAnchor.constraint(equalTo: contentStack.heightAnchor)
        hConstraint.priority = .defaultHigh
        hConstraint.isActive = true

        sheet.transform = CGAffineTransform(scaleX: 0.97, y: 0.97)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        hiddenBottomConstraint?.isActive = false
        shownBottomConstraint?.isActive = true
        UIView.animate(
            withDuration: 0.36,
            delay: 0,
            usingSpringWithDamping: 0.86,
            initialSpringVelocity: 0.3,
            options: [.allowUserInteraction, .curveEaseOut],
            animations: {
                self.dimView.alpha = 1.0
                self.sheet.transform = .identity
                self.view.layoutIfNeeded()
            },
            completion: nil
        )
    }

    private func buildContent() {
        // 1. Vinyl-Peek Header
        contentStack.addArrangedSubview(buildHeader())

        // 2. 3-Tile Quick Action Row
        contentStack.addArrangedSubview(buildQuickTiles())

        // 3. Group 1: Discovery & Controls
        var g1: [UIView] = []
        if svc.findArtist(named: song.displayArtist) != nil {
            let primaryArtist = song.displayArtist.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? song.displayArtist
            g1.append(makeRow(
                title: "Mở nghệ sĩ",
                subtitle: primaryArtist,
                icon: TabIcons.artist(),
                badge: nil,
                showChevron: true,
                action: #selector(onTapArtist)
            ))
        }
        let sleepLabel = svc.sleepTimerLabel()
        g1.append(makeRow(
            title: "Hẹn giờ tắt nhạc",
            subtitle: nil,
            icon: TabIcons.moon(),
            badge: sleepLabel,
            badgeActive: sleepLabel != "Tắt",
            showChevron: false,
            action: #selector(onTapSleep)
        ))
        g1.append(makeRow(
            title: "Lời màn khóa",
            subtitle: nil,
            icon: TabIcons.lyricsBubble(),
            badge: svc.lockLyricsEnabled ? "Bật" : "Tắt",
            badgeActive: svc.lockLyricsEnabled,
            showChevron: false,
            action: #selector(onTapLockLyrics)
        ))
        g1.append(makeRow(
            title: "Phiên âm (KR/JP/CN)",
            subtitle: nil,
            icon: TabIcons.lyrics(),
            badge: svc.romanizationEnabled ? "Bật" : "Tắt",
            badgeActive: svc.romanizationEnabled,
            showChevron: false,
            action: #selector(onTapRoman)
        ))
        contentStack.addArrangedSubview(makeGroupCard(rows: g1))

        // 4. Group 2: Offline, Lyrics Request, Info, Settings
        var g2: [UIView] = []
        if svc.lyrics.isEmpty && !song.video_id.hasPrefix("local:") {
            let sent = svc.hasRequestedLyrics(song.video_id)
            g2.append(makeRow(
                title: sent ? "Đã gửi yêu cầu lời" : "Yêu cầu lời đồng bộ",
                subtitle: nil,
                icon: TabIcons.plus(),
                badge: sent ? "✓" : nil,
                badgeActive: sent,
                showChevron: !sent,
                action: #selector(onTapRequestLyrics)
            ))
        }
        let isCached = cache.isCached(videoId: song.video_id)
        g2.append(makeRow(
            title: isCached ? "Xóa bộ nhớ đệm" : "Tải về máy",
            subtitle: nil,
            icon: TabIcons.offline(),
            badge: isCached ? "Offline" : nil,
            badgeActive: isCached,
            showChevron: false,
            action: #selector(onTapOffline)
        ))
        g2.append(makeRow(
            title: "Thông tin bài hát",
            subtitle: nil,
            icon: TabIcons.songNote(),
            badge: nil,
            showChevron: true,
            action: #selector(onTapInfo)
        ))
        g2.append(makeRow(
            title: "Cài đặt",
            subtitle: nil,
            icon: TabIcons.settings(),
            badge: nil,
            showChevron: true,
            action: #selector(onTapSettings)
        ))
        contentStack.addArrangedSubview(makeGroupCard(rows: g2))

        // 5. Destructive row
        let dis = svc.isDisliked(song.video_id)
        let disRow = makeRow(
            title: dis ? "Cho phép phát lại bài này" : "Không phát bài này",
            subtitle: nil,
            icon: TabIcons.queueInfinity(),
            badge: nil,
            showChevron: false,
            destructive: !dis,
            action: #selector(onTapDislike)
        )
        contentStack.addArrangedSubview(makeGroupCard(rows: [disRow]))
    }

    private func buildHeader() -> UIView {
        let row = UIView()
        row.translatesAutoresizingMaskIntoConstraints = false
        row.heightAnchor.constraint(equalToConstant: 62).isActive = true

        // Vinyl disc peeking behind artwork (SoundCloud reference)
        let vinyl = UIView()
        vinyl.translatesAutoresizingMaskIntoConstraints = false
        vinyl.backgroundColor = UIColor(red: 0.08, green: 0.08, blue: 0.10, alpha: 1.0)
        vinyl.layer.cornerRadius = 24
        vinyl.layer.borderWidth = 1
        vinyl.layer.borderColor = UIColor(white: 1.0, alpha: 0.18).cgColor
        let groove = UIView()
        groove.translatesAutoresizingMaskIntoConstraints = false
        groove.layer.cornerRadius = 15
        groove.layer.borderWidth = 1
        groove.layer.borderColor = UIColor(white: 1.0, alpha: 0.12).cgColor
        vinyl.addSubview(groove)
        let centerDot = UIView()
        centerDot.translatesAutoresizingMaskIntoConstraints = false
        centerDot.backgroundColor = UIColor(red: 0.98, green: 0.14, blue: 0.24, alpha: 0.9)
        centerDot.layer.cornerRadius = 6
        vinyl.addSubview(centerDot)
        row.addSubview(vinyl)

        let art = UIImageView()
        art.translatesAutoresizingMaskIntoConstraints = false
        art.contentMode = .scaleAspectFill
        art.clipsToBounds = true
        art.layer.cornerRadius = 10
        art.backgroundColor = UIColor(white: 1.0, alpha: 0.10)
        if let cached = artworkImage {
            art.image = cached
        } else {
            art.image = TabIcons.songNote()
            art.tintColor = UIColor(white: 1.0, alpha: 0.5)
        }
        row.addSubview(art)

        let titleLbl = UILabel()
        titleLbl.text = song.displayTitle
        titleLbl.textColor = .white
        titleLbl.font = UIFont.systemFont(ofSize: 16, weight: .bold)
        titleLbl.lineBreakMode = .byTruncatingTail

        let subLbl = UILabel()
        subLbl.text = svc.currentArtistAlbumText()
        subLbl.textColor = UIColor(white: 1.0, alpha: 0.65)
        subLbl.font = UIFont.systemFont(ofSize: 12.5, weight: .medium)
        subLbl.lineBreakMode = .byTruncatingTail

        let textStack = UIStackView(arrangedSubviews: [titleLbl, subLbl])
        textStack.axis = .vertical
        textStack.spacing = 2
        textStack.translatesAutoresizingMaskIntoConstraints = false
        row.addSubview(textStack)

        favBtn.translatesAutoresizingMaskIntoConstraints = false
        favBtn.backgroundColor = UIColor(white: 1.0, alpha: 0.12)
        favBtn.layer.cornerRadius = 19
        favBtn.addTarget(self, action: #selector(onTapFav), for: .touchUpInside)
        favBtn.enableSpringTap()
        syncFavBtn()
        row.addSubview(favBtn)

        NSLayoutConstraint.activate([
            art.leadingAnchor.constraint(equalTo: row.leadingAnchor, constant: 2),
            art.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            art.widthAnchor.constraint(equalToConstant: 52),
            art.heightAnchor.constraint(equalToConstant: 52),

            vinyl.centerYAnchor.constraint(equalTo: art.centerYAnchor),
            vinyl.leadingAnchor.constraint(equalTo: art.trailingAnchor, constant: -32),
            vinyl.widthAnchor.constraint(equalToConstant: 48),
            vinyl.heightAnchor.constraint(equalToConstant: 48),

            groove.centerXAnchor.constraint(equalTo: vinyl.centerXAnchor),
            groove.centerYAnchor.constraint(equalTo: vinyl.centerYAnchor),
            groove.widthAnchor.constraint(equalToConstant: 30),
            groove.heightAnchor.constraint(equalToConstant: 30),

            centerDot.centerXAnchor.constraint(equalTo: vinyl.centerXAnchor),
            centerDot.centerYAnchor.constraint(equalTo: vinyl.centerYAnchor),
            centerDot.widthAnchor.constraint(equalToConstant: 12),
            centerDot.heightAnchor.constraint(equalToConstant: 12),

            favBtn.trailingAnchor.constraint(equalTo: row.trailingAnchor, constant: -2),
            favBtn.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            favBtn.widthAnchor.constraint(equalToConstant: 38),
            favBtn.heightAnchor.constraint(equalToConstant: 38),

            textStack.leadingAnchor.constraint(equalTo: vinyl.trailingAnchor, constant: 12),
            textStack.trailingAnchor.constraint(equalTo: favBtn.leadingAnchor, constant: -10),
            textStack.centerYAnchor.constraint(equalTo: row.centerYAnchor)
        ])
        return row
    }

    private func syncFavBtn() {
        let on = svc.isFavorite(song.video_id)
        favBtn.setImage(on ? TabIcons.heartFill() : TabIcons.heartOutline(), for: .normal)
        favBtn.tintColor = on ? theme.nowPlayingPalette.accent : UIColor(white: 1.0, alpha: 0.90)
    }

    private func buildQuickTiles() -> UIView {
        let row = UIStackView()
        row.axis = .horizontal
        row.spacing = 8
        row.distribution = .fillEqually
        row.heightAnchor.constraint(equalToConstant: 66).isActive = true

        configureTile(instTile, iconView: instTileIcon, label: instTileLabel, icon: TabIcons.songNote(), title: "Không lời")
        instTile.addTarget(self, action: #selector(onTapInstTile), for: .touchUpInside)
        syncInstTile()

        let plTile = UIButton(type: .custom)
        configureTile(plTile, iconView: UIImageView(), label: UILabel(), icon: TabIcons.playlistCover(), title: "Playlist")
        plTile.addTarget(self, action: #selector(onTapAddPlaylist), for: .touchUpInside)

        let shTile = UIButton(type: .custom)
        configureTile(shTile, iconView: UIImageView(), label: UILabel(), icon: TabIcons.queue(), title: "Chia sẻ")
        shTile.addTarget(self, action: #selector(onTapShare), for: .touchUpInside)

        row.addArrangedSubview(instTile)
        row.addArrangedSubview(plTile)
        row.addArrangedSubview(shTile)
        return row
    }

    private func configureTile(_ btn: UIButton, iconView: UIImageView, label: UILabel, icon: UIImage, title: String) {
        btn.layer.cornerRadius = 14
        btn.layer.borderWidth = 0.5
        btn.layer.borderColor = UIColor(white: 1.0, alpha: 0.12).cgColor
        btn.backgroundColor = UIColor(white: 1.0, alpha: 0.10)
        btn.enableSpringTap()

        iconView.image = icon
        iconView.tintColor = .white
        iconView.contentMode = .scaleAspectFit
        iconView.widthAnchor.constraint(equalToConstant: 21).isActive = true
        iconView.heightAnchor.constraint(equalToConstant: 21).isActive = true

        label.text = title
        label.textColor = .white
        label.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
        label.textAlignment = .center

        let st = UIStackView(arrangedSubviews: [iconView, label])
        st.axis = .vertical
        st.alignment = .center
        st.spacing = 5
        st.isUserInteractionEnabled = false
        st.translatesAutoresizingMaskIntoConstraints = false
        btn.addSubview(st)
        NSLayoutConstraint.activate([
            st.centerXAnchor.constraint(equalTo: btn.centerXAnchor),
            st.centerYAnchor.constraint(equalTo: btn.centerYAnchor)
        ])
    }

    private func syncInstTile() {
        let on = svc.instrumentalMode
        instTile.backgroundColor = on ? theme.nowPlayingPalette.accent : UIColor(white: 1.0, alpha: 0.10)
        instTile.layer.borderColor = (on ? theme.nowPlayingPalette.accent : UIColor(white: 1.0, alpha: 0.12)).cgColor
        instTileIcon.tintColor = .white
        instTileLabel.text = on ? "Đang bật" : "Không lời"
    }

    private func makeGroupCard(rows: [UIView]) -> UIView {
        let card = UIView()
        card.backgroundColor = UIColor(white: 1.0, alpha: 0.08)
        card.layer.cornerRadius = 15
        card.layer.borderWidth = 0.5
        card.layer.borderColor = UIColor(white: 1.0, alpha: 0.10).cgColor
        card.clipsToBounds = true

        let st = UIStackView()
        st.axis = .vertical
        st.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(st)
        NSLayoutConstraint.activate([
            st.topAnchor.constraint(equalTo: card.topAnchor),
            st.bottomAnchor.constraint(equalTo: card.bottomAnchor),
            st.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            st.trailingAnchor.constraint(equalTo: card.trailingAnchor)
        ])

        for (idx, r) in rows.enumerated() {
            if idx > 0 {
                let div = UIView()
                div.backgroundColor = UIColor(white: 1.0, alpha: 0.10)
                div.heightAnchor.constraint(equalToConstant: 0.5).isActive = true
                st.addArrangedSubview(div)
            }
            st.addArrangedSubview(r)
        }
        return card
    }

    private func makeRow(
        title: String,
        subtitle: String?,
        icon: UIImage,
        badge: String?,
        badgeActive: Bool = false,
        showChevron: Bool,
        destructive: Bool = false,
        action: Selector
    ) -> UIView {
        let btn = UIButton(type: .custom)
        btn.heightAnchor.constraint(equalToConstant: subtitle == nil ? 48 : 54).isActive = true
        btn.addTarget(self, action: action, for: .touchUpInside)
        btn.addTarget(self, action: #selector(onRowTouchDown(_:)), for: .touchDown)
        btn.addTarget(self, action: #selector(onRowTouchUp(_:)), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])

        let iv = UIImageView(image: icon)
        iv.contentMode = .scaleAspectFit
        iv.tintColor = destructive ? UIColor(red: 1.0, green: 0.34, blue: 0.34, alpha: 1.0) : UIColor(white: 1.0, alpha: 0.90)
        iv.translatesAutoresizingMaskIntoConstraints = false
        btn.addSubview(iv)

        let titleLbl = UILabel()
        titleLbl.text = title
        titleLbl.font = UIFont.systemFont(ofSize: 15, weight: .medium)
        titleLbl.textColor = destructive ? UIColor(red: 1.0, green: 0.36, blue: 0.36, alpha: 1.0) : .white

        let textStack = UIStackView(arrangedSubviews: [titleLbl])
        textStack.axis = .vertical
        textStack.spacing = 1
        textStack.isUserInteractionEnabled = false
        textStack.translatesAutoresizingMaskIntoConstraints = false
        if let sub = subtitle, !sub.isEmpty {
            let subLbl = UILabel()
            subLbl.text = sub
            subLbl.font = UIFont.systemFont(ofSize: 12, weight: .regular)
            subLbl.textColor = UIColor(white: 1.0, alpha: 0.55)
            textStack.addArrangedSubview(subLbl)
        }
        btn.addSubview(textStack)

        var trailAnchor = btn.trailingAnchor
        var trailConst: CGFloat = -14

        if showChevron {
            let ch = UILabel()
            ch.text = "›"
            ch.textColor = UIColor(white: 1.0, alpha: 0.40)
            ch.font = UIFont.systemFont(ofSize: 20, weight: .medium)
            ch.translatesAutoresizingMaskIntoConstraints = false
            btn.addSubview(ch)
            NSLayoutConstraint.activate([
                ch.trailingAnchor.constraint(equalTo: btn.trailingAnchor, constant: -14),
                ch.centerYAnchor.constraint(equalTo: btn.centerYAnchor)
            ])
            trailAnchor = ch.leadingAnchor
            trailConst = -8
        }

        if let bText = badge, !bText.isEmpty {
            let pill = UILabel()
            pill.text = "  \(bText)  "
            pill.font = UIFont.systemFont(ofSize: 11.5, weight: .semibold)
            pill.textColor = badgeActive ? .white : UIColor(white: 1.0, alpha: 0.72)
            pill.backgroundColor = badgeActive ? theme.nowPlayingPalette.accent.withAlphaComponent(0.90) : UIColor(white: 1.0, alpha: 0.14)
            pill.layer.cornerRadius = 10
            pill.clipsToBounds = true
            pill.translatesAutoresizingMaskIntoConstraints = false
            pill.heightAnchor.constraint(equalToConstant: 21).isActive = true
            btn.addSubview(pill)
            NSLayoutConstraint.activate([
                pill.trailingAnchor.constraint(equalTo: trailAnchor, constant: trailConst),
                pill.centerYAnchor.constraint(equalTo: btn.centerYAnchor)
            ])
            trailAnchor = pill.leadingAnchor
            trailConst = -8
        }

        NSLayoutConstraint.activate([
            iv.leadingAnchor.constraint(equalTo: btn.leadingAnchor, constant: 15),
            iv.centerYAnchor.constraint(equalTo: btn.centerYAnchor),
            iv.widthAnchor.constraint(equalToConstant: 20),
            iv.heightAnchor.constraint(equalToConstant: 20),

            textStack.leadingAnchor.constraint(equalTo: iv.trailingAnchor, constant: 13),
            textStack.trailingAnchor.constraint(lessThanOrEqualTo: trailAnchor, constant: trailConst),
            textStack.centerYAnchor.constraint(equalTo: btn.centerYAnchor)
        ])
        return btn
    }

    @objc private func onRowTouchDown(_ btn: UIButton) {
        btn.backgroundColor = UIColor(white: 1.0, alpha: 0.12)
    }

    @objc private func onRowTouchUp(_ btn: UIButton) {
        UIView.animate(withDuration: 0.16) { btn.backgroundColor = .clear }
    }

    // MARK: - Dismiss & Gestures

    private func dismissSheet(completion: (() -> Void)? = nil) {
        shownBottomConstraint?.isActive = false
        hiddenBottomConstraint?.isActive = true
        UIView.animate(withDuration: 0.24, delay: 0, options: [.curveEaseIn], animations: {
            self.dimView.alpha = 0
            self.sheet.transform = CGAffineTransform(scaleX: 0.97, y: 0.97)
            self.view.layoutIfNeeded()
        }) { _ in
            self.dismiss(animated: false, completion: completion)
        }
    }

    @objc private func onDismiss() { dismissSheet() }

    @objc private func onPan(_ gr: UIPanGestureRecognizer) {
        let dy = max(0, gr.translation(in: view).y)
        let vy = gr.velocity(in: view).y
        switch gr.state {
        case .changed:
            sheet.transform = CGAffineTransform(translationX: 0, y: dy)
            dimView.alpha = max(0, 1.0 - dy / 320.0)
        case .ended, .cancelled:
            if dy > 95 || vy > 600 {
                dismissSheet()
            } else {
                UIView.animate(withDuration: 0.32, delay: 0, usingSpringWithDamping: 0.84, initialSpringVelocity: 0.2, options: [.allowUserInteraction], animations: {
                    self.sheet.transform = .identity
                    self.dimView.alpha = 1.0
                }, completion: nil)
            }
        default:
            break
        }
    }

    // MARK: - Actions

    @objc private func onTapFav() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        svc.toggleFavorite(song.video_id)
        syncFavBtn()
        favBtn.zmPopBounce(scale: 1.24)
    }

    @objc private func onTapInstTile() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        svc.instrumentalMode.toggle()
        syncInstTile()
        onSyncBottomIcons()
        instTile.zmPopBounce(scale: 1.05)
    }

    @objc private func onTapAddPlaylist() {
        dismissSheet { [weak self] in
            guard let self = self, let host = self.hostVC else { return }
            presentPlaylistPicker(from: host, videoId: self.song.video_id)
        }
    }

    @objc private func onTapShare() {
        dismissSheet { [weak self] in
            guard let self = self, let host = self.hostVC, !self.song.video_id.hasPrefix("local:") else { return }
            let text = "Đang nghe \(self.song.displayTitle) — \(self.song.displayArtist)\nhttps://www.youtube.com/watch?v=\(self.song.video_id)"
            let av = UIActivityViewController(activityItems: [text], applicationActivities: nil)
            av.popoverPresentationController?.sourceView = host.view
            host.present(av, animated: true)
        }
    }

    @objc private func onTapArtist() {
        dismissSheet { [weak self] in self?.onOpenArtist() }
    }

    @objc private func onTapSleep() {
        dismissSheet { [weak self] in self?.onShowSleepTimer() }
    }

    @objc private func onTapLockLyrics() {
        svc.lockLyricsEnabled.toggle()
        reloadGroupContent()
    }

    @objc private func onTapRoman() {
        svc.romanizationEnabled.toggle()
        onSyncLyrics()
        reloadGroupContent()
    }

    @objc private func onTapRequestLyrics() {
        guard !svc.hasRequestedLyrics(song.video_id) else { return }
        dismissSheet { [weak self] in
            guard let self = self, let host = self.hostVC else { return }
            self.svc.requestLyricsAlignment(for: self.song) { _, msg in
                let a = UIAlertController(title: "Yêu cầu lời bài hát", message: msg, preferredStyle: .alert)
                a.addAction(UIAlertAction(title: "OK", style: .default))
                host.present(a, animated: true)
            }
        }
    }

    @objc private func onTapOffline() {
        if cache.isCached(videoId: song.video_id) {
            cache.removeCached(videoId: song.video_id)
            reloadGroupContent()
        } else {
            let summary = svc.library.first(where: { $0.video_id == song.video_id })
                ?? SongSummary(
                    video_id: song.video_id,
                    title: song.title,
                    artist: song.artist,
                    album: song.album,
                    duration: song.duration,
                    category: song.category,
                    updated_at: nil
                )
            dismissSheet { [weak self] in
                guard let self = self else { return }
                self.svc.downloadSongOffline(summary, completion: nil)
            }
        }
    }

    @objc private func onTapInfo() {
        let isCached = cache.isCached(videoId: song.video_id)
        let dur = song.duration.map { MusicPlayerService.formatTime($0) } ?? "—"
        let year = song.year.map { "\($0)" } ?? "—"
        let genre = (song.genre?.isEmpty == false) ? song.genre! : "—"
        let album = (song.album?.isEmpty == false) ? song.album! : "—"
        let msg = "Nghệ sĩ: \(song.displayArtist)\nAlbum: \(album)\nNăm: \(year)\nThể loại: \(genre)\nThời lượng: \(dur)\nOffline: \(isCached ? "Đã tải" : "Chưa tải")"
        dismissSheet { [weak self] in
            guard let self = self, let host = self.hostVC else { return }
            let a = UIAlertController(title: self.song.displayTitle, message: msg, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Đóng", style: .default))
            host.present(a, animated: true)
        }
    }

    @objc private func onTapSettings() {
        dismissSheet { [weak self] in
            guard let self = self, let host = self.hostVC else { return }
            let p = self.theme.palette
            let nav = UINavigationController(rootViewController: SettingsViewController())
            nav.navigationBar.barStyle = p.isDark ? .black : .default
            nav.navigationBar.isTranslucent = false
            nav.navigationBar.barTintColor = p.tabBg
            nav.navigationBar.tintColor = p.accent
            nav.navigationBar.titleTextAttributes = [.foregroundColor: p.text]
            host.present(nav, animated: true)
        }
    }

    @objc private func onTapDislike() {
        svc.toggleDislike(song.video_id)
        dismissSheet()
    }

    private func reloadGroupContent() {
        for v in contentStack.arrangedSubviews {
            contentStack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        buildContent()
    }
}
