import UIKit

final class NowPlayingViewController: UIViewController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared

    // Full-bleed artwork backdrop (BitChord-style upper fill + smooth fade gradient)
    private let artworkView = UIImageView()
    private let fadeGrad = CAGradientLayer()
    private let topScrim = CAGradientLayer()

    // Top overlay bar
    private let dismissBtn = UIButton(type: .system)
    private let sleepBtn = UIButton(type: .system)
    private let sleepBadge = UILabel()
    private let lockLyricBtn = UIButton(type: .system)
    private let moreBtn = UIButton(type: .system)

    // Metadata + preview lyric + controls
    private let bottomArea = UIView()
    private let titleLabel = UILabel()
    private let artistAlbumLabel = UILabel()
    private let favButton = UIButton(type: .system)

    private let lyricCard = UIView()
    private let curLyricLabel = WordSweepLabel()
    private let romanPreviewLabel = UILabel()

    private let seekSlider = UISlider()
    private let curTimeLabel = UILabel()
    private let durTimeLabel = UILabel()

    private let shuffleBtn = UIButton(type: .system)
    private let prevBtn = UIButton(type: .system)
    private let playBtn = UIButton(type: .system)
    private let nextBtn = UIButton(type: .system)
    private let repeatBtn = UIButton(type: .system)

    private let statusLabel = UILabel()

    // Bottom pill switcher (Lyrics / Queue ∞)
    private let lyricsPill = UIButton(type: .system)
    private let queuePill = UIButton(type: .system)

    // In-screen overlay sheet for Word-Level Lyrics & Queue ∞
    private let overlayContainer = UIView()
    private let overlayCloseBtn = UIButton(type: .system)
    private let lyricsVC = LyricsViewController()
    private let queueVC = QueueViewController()
    private var activeOverlay: Int = 0 // 0=none, 1=lyrics, 2=queue

    private var lyricDisplayLink: CADisplayLink?
    private var isVisible = false
    private var isDraggingSlider = false
    private var artHeightConstraint: NSLayoutConstraint?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    deinit {
        stopLyricDisplayLink()
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupFullBleedBackdrop()
        setupControls()
        setupOverlay()
        observePlayer()
        applyTheme()
        syncAllUI()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let artH = view.bounds.height * 0.62
        artHeightConstraint?.constant = artH
        fadeGrad.frame = view.bounds
        topScrim.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: 110)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isVisible = true
        updateLyricDisplayLinkState()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        isVisible = false
        stopLyricDisplayLink()
    }

    private func setupFullBleedBackdrop() {
        artworkView.translatesAutoresizingMaskIntoConstraints = false
        artworkView.contentMode = .scaleAspectFill
        artworkView.clipsToBounds = true
        artworkView.backgroundColor = UIColor(red: 0.12, green: 0.12, blue: 0.16, alpha: 1.0)
        view.addSubview(artworkView)

        let hCons = artworkView.heightAnchor.constraint(equalToConstant: 420)
        artHeightConstraint = hCons
        NSLayoutConstraint.activate([
            artworkView.topAnchor.constraint(equalTo: view.topAnchor),
            artworkView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            artworkView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            hCons
        ])

        fadeGrad.locations = [0.0, 0.34, 0.56, 0.72, 1.0]
        view.layer.addSublayer(fadeGrad)

        topScrim.colors = [
            UIColor(white: 0.0, alpha: 0.45).cgColor,
            UIColor(white: 0.0, alpha: 0.0).cgColor
        ]
        topScrim.locations = [0.0, 1.0]
        view.layer.addSublayer(topScrim)
    }

    private func updateBackdropGradient() {
        let p = theme.palette
        let base = svc.currentArtwork?.tintedBackdropColor(dark: p.isDark) ?? (p.isDark ? p.gradMid : p.bg)
        fadeGrad.colors = [
            base.withAlphaComponent(0.0).cgColor,
            base.withAlphaComponent(0.18).cgColor,
            base.withAlphaComponent(0.84).cgColor,
            base.withAlphaComponent(0.98).cgColor,
            (p.isDark ? UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 1.0) : p.bg).cgColor
        ]
    }

    private func setupControls() {
        // Top overlay bar
        dismissBtn.setImage(TabIcons.chevronDown(), for: .normal)
        dismissBtn.tintColor = .white
        dismissBtn.backgroundColor = UIColor(white: 0.0, alpha: 0.32)
        dismissBtn.layer.cornerRadius = 18
        dismissBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        dismissBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        dismissBtn.addTarget(self, action: #selector(onDismiss), for: .touchUpInside)
        dismissBtn.enableSpringTap()

        sleepBadge.font = UIFont.systemFont(ofSize: 11, weight: .semibold)
        sleepBadge.textColor = UIColor(red: 1.0, green: 0.86, blue: 0.45, alpha: 1.0)
        sleepBadge.isHidden = true

        sleepBtn.setImage(TabIcons.moon(), for: .normal)
        sleepBtn.tintColor = .white
        sleepBtn.backgroundColor = UIColor(white: 0.0, alpha: 0.32)
        sleepBtn.layer.cornerRadius = 17
        sleepBtn.widthAnchor.constraint(equalToConstant: 34).isActive = true
        sleepBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        sleepBtn.addTarget(self, action: #selector(onSleepTimer), for: .touchUpInside)
        sleepBtn.enableSpringTap()

        lockLyricBtn.titleLabel?.font = UIFont.systemFont(ofSize: 11.5, weight: .semibold)
        lockLyricBtn.layer.cornerRadius = 15
        lockLyricBtn.contentEdgeInsets = UIEdgeInsets(top: 5, left: 10, bottom: 5, right: 10)
        lockLyricBtn.addTarget(self, action: #selector(onToggleLockLyrics), for: .touchUpInside)
        lockLyricBtn.enableSpringTap()

        moreBtn.setImage(TabIcons.more(), for: .normal)
        moreBtn.tintColor = .white
        moreBtn.backgroundColor = UIColor(white: 0.0, alpha: 0.32)
        moreBtn.layer.cornerRadius = 17
        moreBtn.widthAnchor.constraint(equalToConstant: 34).isActive = true
        moreBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        moreBtn.addTarget(self, action: #selector(onMore), for: .touchUpInside)
        moreBtn.enableSpringTap()

        let topBar = UIStackView(arrangedSubviews: [dismissBtn, sleepBadge, UIView(), sleepBtn, lockLyricBtn, moreBtn])
        topBar.axis = .horizontal
        topBar.alignment = .center
        topBar.spacing = 8
        topBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(topBar)

        // Bottom controls area
        bottomArea.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bottomArea)

        titleLabel.font = UIFont.systemFont(ofSize: 23, weight: .bold)
        titleLabel.numberOfLines = 1
        artistAlbumLabel.font = UIFont.systemFont(ofSize: 14, weight: .medium)
        artistAlbumLabel.numberOfLines = 1

        let metaStack = UIStackView(arrangedSubviews: [titleLabel, artistAlbumLabel])
        metaStack.axis = .vertical
        metaStack.spacing = 3

        favButton.setTitle("♡", for: .normal)
        favButton.titleLabel?.font = UIFont.systemFont(ofSize: 26)
        favButton.widthAnchor.constraint(equalToConstant: 42).isActive = true
        favButton.addTarget(self, action: #selector(onToggleFav), for: .touchUpInside)
        favButton.enableSpringTap()

        let metaRow = UIStackView(arrangedSubviews: [metaStack, favButton])
        metaRow.axis = .horizontal
        metaRow.alignment = .center
        metaRow.spacing = 8

        // Word-level preview card (tap opens full Lyrics sheet)
        lyricCard.layer.cornerRadius = 12
        lyricCard.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onOpenLyricsOverlay)))

        curLyricLabel.font = UIFont.systemFont(ofSize: 15.5, weight: .bold)
        curLyricLabel.textAlignment = .center
        curLyricLabel.numberOfLines = 1
        curLyricLabel.setPlainText("—", highlighted: false)

        romanPreviewLabel.font = UIFont.systemFont(ofSize: 11.5, weight: .medium)
        romanPreviewLabel.textAlignment = .center
        romanPreviewLabel.numberOfLines = 1
        romanPreviewLabel.isHidden = true

        let lyrStack = UIStackView(arrangedSubviews: [curLyricLabel, romanPreviewLabel])
        lyrStack.axis = .vertical
        lyrStack.spacing = 2
        lyrStack.translatesAutoresizingMaskIntoConstraints = false
        lyricCard.addSubview(lyrStack)

        NSLayoutConstraint.activate([
            lyrStack.topAnchor.constraint(equalTo: lyricCard.topAnchor, constant: 9),
            lyrStack.bottomAnchor.constraint(equalTo: lyricCard.bottomAnchor, constant: -9),
            lyrStack.leadingAnchor.constraint(equalTo: lyricCard.leadingAnchor, constant: 12),
            lyrStack.trailingAnchor.constraint(equalTo: lyricCard.trailingAnchor, constant: -12)
        ])

        seekSlider.addTarget(self, action: #selector(onSeekDown), for: .touchDown)
        seekSlider.addTarget(self, action: #selector(onSeekChanged), for: .valueChanged)
        seekSlider.addTarget(self, action: #selector(onSeekUp), for: [.touchUpInside, .touchUpOutside, .touchCancel])

        curTimeLabel.text = "0:00"
        curTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
        durTimeLabel.text = "0:00"
        durTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)

        let timeRow = UIStackView(arrangedSubviews: [curTimeLabel, durTimeLabel])
        timeRow.axis = .horizontal
        timeRow.distribution = .equalSpacing

        shuffleBtn.setImage(PlayerIcons.shuffle(), for: .normal)
        shuffleBtn.addTarget(self, action: #selector(onToggleShuffle), for: .touchUpInside)
        shuffleBtn.enableSpringTap()

        prevBtn.setImage(PlayerIcons.prev(), for: .normal)
        prevBtn.addTarget(self, action: #selector(onPrev), for: .touchUpInside)
        prevBtn.enableSpringTap()

        playBtn.setImage(PlayerIcons.play(), for: .normal)
        playBtn.tintColor = .white
        playBtn.layer.cornerRadius = 32
        playBtn.layer.shadowColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0).cgColor
        playBtn.layer.shadowOpacity = 0.42
        playBtn.layer.shadowOffset = CGSize(width: 0, height: 6)
        playBtn.layer.shadowRadius = 12
        playBtn.widthAnchor.constraint(equalToConstant: 64).isActive = true
        playBtn.heightAnchor.constraint(equalToConstant: 64).isActive = true
        playBtn.addTarget(self, action: #selector(onPlayPause), for: .touchUpInside)
        playBtn.enableSpringTap()

        nextBtn.setImage(PlayerIcons.next(), for: .normal)
        nextBtn.addTarget(self, action: #selector(onNext), for: .touchUpInside)
        nextBtn.enableSpringTap()

        repeatBtn.setImage(PlayerIcons.repeatIcon(), for: .normal)
        repeatBtn.addTarget(self, action: #selector(onCycleRepeat), for: .touchUpInside)
        repeatBtn.enableSpringTap()

        let controlsRow = UIStackView(arrangedSubviews: [shuffleBtn, prevBtn, playBtn, nextBtn, repeatBtn])
        controlsRow.axis = .horizontal
        controlsRow.alignment = .center
        controlsRow.distribution = .equalSpacing

        statusLabel.font = UIFont.systemFont(ofSize: 11.5)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 1

        // Minimalist bottom pill actions: Lời hát | Hàng chờ ∞
        stylePill(lyricsPill, title: "  Lời hát", image: TabIcons.lyrics(), action: #selector(onOpenLyricsOverlay))
        stylePill(queuePill, title: "  Hàng chờ ∞", image: TabIcons.queue(), action: #selector(onOpenQueueOverlay))

        let pillRow = UIStackView(arrangedSubviews: [lyricsPill, queuePill])
        pillRow.axis = .horizontal
        pillRow.spacing = 10
        pillRow.distribution = .fillEqually

        let stack = UIStackView(arrangedSubviews: [metaRow, lyricCard, seekSlider, timeRow, controlsRow, statusLabel, pillRow])
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(2, after: seekSlider)
        stack.setCustomSpacing(6, after: statusLabel)
        stack.translatesAutoresizingMaskIntoConstraints = false
        bottomArea.addSubview(stack)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            topBar.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8),
            topBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            topBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            bottomArea.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            bottomArea.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
            bottomArea.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -14),

            stack.topAnchor.constraint(equalTo: bottomArea.topAnchor),
            stack.leadingAnchor.constraint(equalTo: bottomArea.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: bottomArea.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomArea.bottomAnchor)
        ])

        // Swipe down on artwork to dismiss smoothly
        let swipe = UISwipeGestureRecognizer(target: self, action: #selector(onDismiss))
        swipe.direction = .down
        view.addGestureRecognizer(swipe)
    }

    private func stylePill(_ btn: UIButton, title: String, image: UIImage, action: Selector) {
        btn.setImage(image, for: .normal)
        btn.setTitle(title, for: .normal)
        btn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
        btn.layer.cornerRadius = 18
        btn.layer.borderWidth = 1
        btn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        btn.addTarget(self, action: action, for: .touchUpInside)
        btn.enableSpringTap()
    }

    private func setupOverlay() {
        overlayContainer.translatesAutoresizingMaskIntoConstraints = false
        overlayContainer.layer.cornerRadius = 18
        overlayContainer.clipsToBounds = true
        overlayContainer.isHidden = true
        view.addSubview(overlayContainer)

        lyricsVC.embeddedMode = true
        queueVC.embeddedMode = true
        addChild(lyricsVC)
        addChild(queueVC)
        lyricsVC.view.translatesAutoresizingMaskIntoConstraints = false
        queueVC.view.translatesAutoresizingMaskIntoConstraints = false
        overlayContainer.addSubview(lyricsVC.view)
        overlayContainer.addSubview(queueVC.view)
        lyricsVC.didMove(toParent: self)
        queueVC.didMove(toParent: self)

        overlayCloseBtn.setImage(TabIcons.chevronDown(), for: .normal)
        overlayCloseBtn.translatesAutoresizingMaskIntoConstraints = false
        overlayCloseBtn.addTarget(self, action: #selector(onCloseOverlay), for: .touchUpInside)
        overlayContainer.addSubview(overlayCloseBtn)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            overlayContainer.topAnchor.constraint(equalTo: guide.topAnchor, constant: 52),
            overlayContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            overlayContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
            overlayContainer.bottomAnchor.constraint(equalTo: bottomArea.topAnchor, constant: -12),

            overlayCloseBtn.topAnchor.constraint(equalTo: overlayContainer.topAnchor, constant: 8),
            overlayCloseBtn.trailingAnchor.constraint(equalTo: overlayContainer.trailingAnchor, constant: -10),
            overlayCloseBtn.widthAnchor.constraint(equalToConstant: 32),
            overlayCloseBtn.heightAnchor.constraint(equalToConstant: 32),

            lyricsVC.view.topAnchor.constraint(equalTo: overlayContainer.topAnchor, constant: 30),
            lyricsVC.view.leadingAnchor.constraint(equalTo: overlayContainer.leadingAnchor),
            lyricsVC.view.trailingAnchor.constraint(equalTo: overlayContainer.trailingAnchor),
            lyricsVC.view.bottomAnchor.constraint(equalTo: overlayContainer.bottomAnchor),

            queueVC.view.topAnchor.constraint(equalTo: overlayContainer.topAnchor, constant: 30),
            queueVC.view.leadingAnchor.constraint(equalTo: overlayContainer.leadingAnchor),
            queueVC.view.trailingAnchor.constraint(equalTo: overlayContainer.trailingAnchor),
            queueVC.view.bottomAnchor.constraint(equalTo: overlayContainer.bottomAnchor)
        ])
    }

    private func observePlayer() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(syncAllUI), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncAllUI), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncArtwork), name: .zmArtworkUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncLyrics), name: .zmLyricChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncProgress), name: .zmProgressUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncStatus), name: .zmStatusMessage, object: nil)
        nc.addObserver(self, selector: #selector(syncFav), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncQueueBadge), name: .zmQueueChanged, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        titleLabel.textColor = p.text
        artistAlbumLabel.textColor = p.subText
        lyricCard.backgroundColor = p.card
        curLyricLabel.baseColor = p.subText
        curLyricLabel.highlightColor = p.lyricHighlight
        romanPreviewLabel.textColor = p.subText
        seekSlider.minimumTrackTintColor = p.accent
        seekSlider.maximumTrackTintColor = p.isDark ? UIColor(white: 1.0, alpha: 0.22) : UIColor(white: 0.0, alpha: 0.16)
        curTimeLabel.textColor = p.subText
        durTimeLabel.textColor = p.subText
        prevBtn.tintColor = p.text
        nextBtn.tintColor = p.text
        playBtn.backgroundColor = p.accent
        statusLabel.textColor = p.subText
        overlayContainer.backgroundColor = p.isDark ? UIColor(red: 0.08, green: 0.08, blue: 0.11, alpha: 0.96) : UIColor(white: 0.97, alpha: 0.96)
        overlayCloseBtn.tintColor = p.subText
        updateBackdropGradient()
        syncModeButtons()
        syncFav()
        updateLyricDisplayLinkState()
    }

    private func updateLyricDisplayLinkState() {
        let shouldRun = isVisible && svc.isPlaying && !svc.lyrics.isEmpty && activeOverlay == 0 && UIApplication.shared.applicationState == .active
        if shouldRun {
            if lyricDisplayLink == nil {
                let dl = CADisplayLink(target: self, selector: #selector(onLyricDisplayTick))
                dl.add(to: .main, forMode: .common)
                lyricDisplayLink = dl
            }
        } else {
            stopLyricDisplayLink()
        }
    }

    private func stopLyricDisplayLink() {
        lyricDisplayLink?.invalidate()
        lyricDisplayLink = nil
    }

    @objc private func onLyricDisplayTick() {
        let idx = svc.activeLyricIndex
        guard idx >= 0, idx < svc.lyrics.count else { return }
        curLyricLabel.updateProgress(curMs: svc.preciseCurrentTimeMs())
    }

    @objc private func onAppDidEnterBackground() { stopLyricDisplayLink() }
    @objc private func onAppDidBecomeActive() {
        updateLyricDisplayLinkState()
        if isVisible { onLyricDisplayTick() }
    }

    @objc private func syncAllUI() {
        if let song = svc.currentSong {
            titleLabel.text = song.displayTitle
            artistAlbumLabel.text = svc.currentArtistAlbumText()
        } else {
            titleLabel.text = "Chưa chọn bài"
            artistAlbumLabel.text = "Chọn nhạc từ Khám phá hoặc Thư viện"
        }
        playBtn.setImage(svc.isPlaying ? PlayerIcons.pause() : PlayerIcons.play(), for: .normal)
        syncSleepBadge()
        syncArtwork()
        syncLyrics()
        syncProgress()
        syncFav()
        syncStatus()
        syncQueueBadge()
        syncModeButtons()
    }

    private func syncSleepBadge() {
        let sleep = svc.sleepTimerLabel()
        sleepBadge.isHidden = (sleep == "Tắt")
        sleepBadge.text = sleep == "Tắt" ? nil : "☾ \(sleep)"
    }

    @objc private func syncArtwork() {
        UIView.transition(with: artworkView, duration: 0.35, options: .transitionCrossDissolve, animations: {
            self.artworkView.image = self.svc.currentArtwork
        }, completion: nil)
        updateBackdropGradient()
    }

    @objc private func syncLyrics() {
        let idx = svc.activeLyricIndex
        if idx >= 0 && idx < svc.lyrics.count {
            let line = svc.lyrics[idx]
            curLyricLabel.configure(line: line, isActive: true, curMs: svc.preciseCurrentTimeMs())
            if svc.romanizationEnabled, let r = line.romanization, !r.isEmpty {
                romanPreviewLabel.text = r
                romanPreviewLabel.isHidden = false
            } else {
                romanPreviewLabel.isHidden = true
            }
        } else if let first = svc.lyrics.first {
            curLyricLabel.configure(line: first, isActive: false, curMs: 0)
            romanPreviewLabel.isHidden = true
        } else {
            let fallback = svc.currentSong == nil ? "—" : "Bài này chưa có lời đồng bộ"
            curLyricLabel.setPlainText(fallback, highlighted: false)
            romanPreviewLabel.isHidden = true
        }
        updateLyricDisplayLinkState()
    }

    @objc private func syncProgress() {
        guard !isDraggingSlider else { return }
        if svc.duration > 0 {
            seekSlider.maximumValue = Float(svc.duration)
            seekSlider.value = Float(svc.currentTime)
            durTimeLabel.text = MusicPlayerService.formatTime(svc.duration)
        } else {
            seekSlider.maximumValue = 1
            seekSlider.value = 0
            durTimeLabel.text = "0:00"
        }
        curTimeLabel.text = MusicPlayerService.formatTime(svc.currentTime)
        syncSleepBadge()
    }

    @objc private func syncFav() {
        let p = theme.palette
        let fav = svc.currentSong.map { svc.isFavorite($0.video_id) } ?? false
        favButton.setTitle(fav ? "♥" : "♡", for: .normal)
        favButton.setTitleColor(fav ? p.accent : p.text, for: .normal)
    }

    @objc private func syncStatus() {
        statusLabel.text = svc.statusMessage
    }

    @objc private func syncQueueBadge() {
        let label = svc.queue.isEmpty ? "  Hàng chờ ∞" : "  Hàng chờ (\(svc.queue.count))"
        queuePill.setTitle(label, for: .normal)
    }

    private func syncModeButtons() {
        let p = theme.palette
        lockLyricBtn.setTitle(svc.lockLyricsEnabled ? "Lời khóa" : "Khóa: TẮT", for: .normal)
        lockLyricBtn.backgroundColor = svc.lockLyricsEnabled ? p.accent : UIColor(white: 0.0, alpha: 0.34)
        lockLyricBtn.setTitleColor(.white, for: .normal)

        shuffleBtn.tintColor = svc.shuffleEnabled ? p.accent : p.subText
        repeatBtn.tintColor = svc.repeatMode == .off ? p.subText : p.accent
        repeatBtn.layer.borderWidth = svc.repeatMode == .one ? 1.0 : 0.0
        repeatBtn.layer.borderColor = p.accent.cgColor
        repeatBtn.layer.cornerRadius = 11

        let lyrOn = (activeOverlay == 1)
        lyricsPill.backgroundColor = lyrOn ? p.accent : p.chipBg
        lyricsPill.layer.borderColor = (lyrOn ? p.accent : p.border).cgColor
        lyricsPill.tintColor = lyrOn ? .white : p.text
        lyricsPill.setTitleColor(lyrOn ? .white : p.text, for: .normal)

        let qOn = (activeOverlay == 2)
        queuePill.backgroundColor = qOn ? p.accent : p.chipBg
        queuePill.layer.borderColor = (qOn ? p.accent : p.border).cgColor
        queuePill.tintColor = qOn ? .white : p.text
        queuePill.setTitleColor(qOn ? .white : p.text, for: .normal)
    }

    // MARK: - Overlay

    @objc private func onOpenLyricsOverlay() {
        setOverlay(activeOverlay == 1 ? 0 : 1)
    }

    @objc private func onOpenQueueOverlay() {
        setOverlay(activeOverlay == 2 ? 0 : 2)
    }

    @objc private func onCloseOverlay() {
        setOverlay(0)
    }

    private func setOverlay(_ mode: Int) {
        activeOverlay = mode
        let show = (mode != 0)
        lyricsVC.view.isHidden = (mode != 1)
        queueVC.view.isHidden = (mode != 2)
        overlayContainer.isHidden = !show
        syncModeButtons()
        updateLyricDisplayLinkState()
        if mode == 1 {
            lyricsVC.viewDidAppear(false)
        } else {
            lyricsVC.viewWillDisappear(false)
        }
    }

    // MARK: - Actions

    @objc private func onDismiss() {
        dismiss(animated: true)
    }

    @objc private func onToggleLockLyrics() {
        svc.lockLyricsEnabled.toggle()
        syncModeButtons()
    }

    @objc private func onSleepTimer() {
        let sheet = UIAlertController(title: "Hẹn giờ tắt nhạc", message: nil, preferredStyle: .actionSheet)
        let options: [(String, Int)] = [
            ("Tắt hẹn giờ", 0),
            ("15 phút", 15),
            ("30 phút", 30),
            ("45 phút", 45),
            ("60 phút", 60),
            ("Hết bài đang phát", -1)
        ]
        for (title, mins) in options {
            sheet.addAction(UIAlertAction(title: title, style: .default) { [weak self] _ in
                self?.svc.setSleepTimer(minutes: mins)
                self?.syncSleepBadge()
            })
        }
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    @objc private func onMore() {
        guard let song = svc.currentSong else { return }
        let sheet = UIAlertController(title: song.displayTitle, message: svc.currentArtistAlbumText(), preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Thêm vào Playlist...", style: .default) { [weak self] _ in
            guard let self = self else { return }
            presentPlaylistPicker(from: self, videoId: song.video_id)
        })
        let rTitle = svc.romanizationEnabled ? "Tắt phiên âm (CJK/KR)" : "Bật phiên âm (CJK/KR)"
        sheet.addAction(UIAlertAction(title: rTitle, style: .default) { [weak self] _ in
            self?.svc.romanizationEnabled.toggle()
            self?.syncLyrics()
        })
        sheet.addAction(UIAlertAction(title: "Cài đặt", style: .default) { [weak self] _ in
            let nav = UINavigationController(rootViewController: SettingsViewController())
            self?.present(nav, animated: true)
        })
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    @objc private func onToggleFav() {
        guard let vid = svc.currentSong?.video_id else { return }
        svc.toggleFavorite(vid)
    }

    @objc private func onPlayPause() { svc.togglePlayPause() }
    @objc private func onPrev() { svc.playPrevious() }
    @objc private func onNext() { svc.playNext() }

    @objc private func onToggleShuffle() {
        svc.shuffleEnabled.toggle()
        syncModeButtons()
    }

    @objc private func onCycleRepeat() {
        let nextRaw = (svc.repeatMode.rawValue + 1) % 3
        svc.repeatMode = RepeatMode(rawValue: nextRaw) ?? .all
        syncModeButtons()
    }

    @objc private func onSeekDown() { isDraggingSlider = true }
    @objc private func onSeekChanged() {
        curTimeLabel.text = MusicPlayerService.formatTime(Double(seekSlider.value))
    }
    @objc private func onSeekUp() {
        isDraggingSlider = false
        svc.seek(to: Double(seekSlider.value))
    }
}
