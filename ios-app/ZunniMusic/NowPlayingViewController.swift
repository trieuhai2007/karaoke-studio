import UIKit

final class NowPlayingViewController: UIViewController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared

    private let bgGrad = CAGradientLayer()
    private let scrollView = UIScrollView()
    private let contentView = UIView()
    private let headerTitle = UILabel()
    private let lockLyricButton = UIButton(type: .system)
    private let sleepBadge = UILabel()
    private let artContainer = UIView()
    private let artworkImageView = UIImageView()
    private let titleLabel = UILabel()
    private let artistLabel = UILabel()
    private let favButton = UIButton(type: .system)
    private let lyricCard = UIView()
    private let curLyricLabel = WordSweepLabel()
    private let nextLyricLabel = UILabel()
    private var lyricDisplayLink: CADisplayLink?
    private var isVisible = false
    private let seekSlider = UISlider()
    private let curTimeLabel = UILabel()
    private let durTimeLabel = UILabel()
    private let shuffleButton = UIButton(type: .system)
    private let prevButton = UIButton(type: .system)
    private let playButton = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let repeatButton = UIButton(type: .system)
    private let moodHeader = UILabel()
    private let autoplayToggle = UIButton(type: .system)
    private let moodScroll = UIScrollView()
    private var moodButtons: [MoodPreset: UIButton] = [:]
    private let recHeader = UILabel()
    private let recScroll = UIScrollView()
    private let recStack = UIStackView()
    private var lastRecKey = ""
    private let statusLabel = UILabel()
    private var isDraggingSlider = false

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupGradientBackdrop()
        setupUI()
        observePlayer()
        applyTheme()
        syncAllUI()
    }

    deinit {
        stopLyricDisplayLink()
        NotificationCenter.default.removeObserver(self)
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

    private func updateLyricDisplayLinkState() {
        let shouldRun = isVisible && svc.isPlaying && !svc.lyrics.isEmpty && UIApplication.shared.applicationState == .active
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

    @objc private func onAppDidEnterBackground() {
        stopLyricDisplayLink()
    }

    @objc private func onAppDidBecomeActive() {
        updateLyricDisplayLinkState()
        if isVisible { onLyricDisplayTick() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        bgGrad.frame = view.bounds
    }

    private func setupGradientBackdrop() {
        let p = theme.palette
        bgGrad.colors = [p.gradTopDefault.cgColor, p.gradMid.cgColor, p.gradBottom.cgColor]
        bgGrad.locations = [0.0, 0.55, 1.0]
        bgGrad.frame = view.bounds
        view.layer.insertSublayer(bgGrad, at: 0)
    }

    private func updateAmbientGradient(animated: Bool) {
        let p = theme.palette
        let top = svc.currentArtwork?.tintedBackdropColor(dark: p.isDark) ?? p.gradTopDefault
        let targetColors = [top.cgColor, p.gradMid.cgColor, p.gradBottom.cgColor]
        if animated {
            let anim = CABasicAnimation(keyPath: "colors")
            anim.fromValue = bgGrad.presentation()?.colors ?? bgGrad.colors
            anim.toValue = targetColors
            anim.duration = 0.65
            bgGrad.add(anim, forKey: "ambientColors")
        }
        bgGrad.colors = targetColors
    }

    private func setupUI() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = true
        view.addSubview(scrollView)

        contentView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(contentView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: guide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),

            contentView.topAnchor.constraint(equalTo: scrollView.topAnchor),
            contentView.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor),
            contentView.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor),
            contentView.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor),
            contentView.widthAnchor.constraint(equalTo: scrollView.widthAnchor)
        ])

        headerTitle.text = "Zunni Music"
        headerTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)

        sleepBadge.font = UIFont.systemFont(ofSize: 11, weight: .semibold)
        sleepBadge.isHidden = true

        let leftHead = UIStackView(arrangedSubviews: [headerTitle, sleepBadge])
        leftHead.axis = .horizontal
        leftHead.spacing = 8
        leftHead.alignment = .center

        lockLyricButton.titleLabel?.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
        lockLyricButton.layer.cornerRadius = 14
        lockLyricButton.layer.borderWidth = 1
        lockLyricButton.contentEdgeInsets = UIEdgeInsets(top: 5, left: 10, bottom: 5, right: 10)
        lockLyricButton.addTarget(self, action: #selector(onToggleLockLyrics), for: .touchUpInside)
        lockLyricButton.enableSpringTap()

        let topBar = UIStackView(arrangedSubviews: [leftHead, lockLyricButton])
        topBar.axis = .horizontal
        topBar.alignment = .center
        topBar.distribution = .equalSpacing

        artworkImageView.contentMode = .scaleAspectFill
        artworkImageView.clipsToBounds = true
        artworkImageView.layer.cornerRadius = 16
        artworkImageView.translatesAutoresizingMaskIntoConstraints = false

        artContainer.translatesAutoresizingMaskIntoConstraints = false
        artContainer.layer.shadowColor = UIColor.black.cgColor
        artContainer.layer.shadowOpacity = 0.42
        artContainer.layer.shadowOffset = CGSize(width: 0, height: 12)
        artContainer.layer.shadowRadius = 20
        artContainer.addSubview(artworkImageView)

        titleLabel.text = "Chưa chọn bài"
        titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        titleLabel.numberOfLines = 1

        artistLabel.text = "Mở tab Thư viện để chọn nhạc"
        artistLabel.font = UIFont.systemFont(ofSize: 14, weight: .regular)
        artistLabel.numberOfLines = 1

        let metaStack = UIStackView(arrangedSubviews: [titleLabel, artistLabel])
        metaStack.axis = .vertical
        metaStack.spacing = 2

        favButton.setTitle("♡", for: .normal)
        favButton.titleLabel?.font = UIFont.systemFont(ofSize: 25)
        favButton.widthAnchor.constraint(equalToConstant: 40).isActive = true
        favButton.addTarget(self, action: #selector(onToggleFav), for: .touchUpInside)
        favButton.enableSpringTap()

        let metaRow = UIStackView(arrangedSubviews: [metaStack, favButton])
        metaRow.axis = .horizontal
        metaRow.alignment = .center
        metaRow.spacing = 8

        lyricCard.layer.cornerRadius = 12
        lyricCard.translatesAutoresizingMaskIntoConstraints = false
        lyricCard.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onOpenLyricsTab)))

        curLyricLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        curLyricLabel.textAlignment = .center
        curLyricLabel.numberOfLines = 1
        curLyricLabel.setPlainText("—", highlighted: false)

        nextLyricLabel.text = ""
        nextLyricLabel.font = UIFont.systemFont(ofSize: 12, weight: .regular)
        nextLyricLabel.textAlignment = .center
        nextLyricLabel.numberOfLines = 1

        let lyrStack = UIStackView(arrangedSubviews: [curLyricLabel, nextLyricLabel])
        lyrStack.axis = .vertical
        lyrStack.spacing = 2
        lyrStack.translatesAutoresizingMaskIntoConstraints = false
        lyricCard.addSubview(lyrStack)

        seekSlider.addTarget(self, action: #selector(onSeekDown), for: .touchDown)
        seekSlider.addTarget(self, action: #selector(onSeekChanged), for: .valueChanged)
        seekSlider.addTarget(self, action: #selector(onSeekUp), for: [.touchUpInside, .touchUpOutside, .touchCancel])

        curTimeLabel.text = "0:00"
        curTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        durTimeLabel.text = "0:00"
        durTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)

        let timeRow = UIStackView(arrangedSubviews: [curTimeLabel, durTimeLabel])
        timeRow.axis = .horizontal
        timeRow.distribution = .equalSpacing

        shuffleButton.setImage(PlayerIcons.shuffle(), for: .normal)
        shuffleButton.setTitle(nil, for: .normal)
        shuffleButton.addTarget(self, action: #selector(onToggleShuffle), for: .touchUpInside)
        shuffleButton.enableSpringTap()

        prevButton.setImage(PlayerIcons.prev(), for: .normal)
        prevButton.setTitle(nil, for: .normal)
        prevButton.addTarget(self, action: #selector(onPrev), for: .touchUpInside)
        prevButton.enableSpringTap()

        playButton.setImage(PlayerIcons.play(), for: .normal)
        playButton.setTitle(nil, for: .normal)
        playButton.tintColor = .white
        playButton.layer.cornerRadius = 29
        playButton.layer.shadowColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0).cgColor
        playButton.layer.shadowOpacity = 0.45
        playButton.layer.shadowOffset = CGSize(width: 0, height: 5)
        playButton.layer.shadowRadius = 11
        playButton.widthAnchor.constraint(equalToConstant: 58).isActive = true
        playButton.heightAnchor.constraint(equalToConstant: 58).isActive = true
        playButton.addTarget(self, action: #selector(onPlayPause), for: .touchUpInside)
        playButton.enableSpringTap()

        nextButton.setImage(PlayerIcons.next(), for: .normal)
        nextButton.setTitle(nil, for: .normal)
        nextButton.addTarget(self, action: #selector(onNext), for: .touchUpInside)
        nextButton.enableSpringTap()

        repeatButton.setImage(PlayerIcons.repeatIcon(), for: .normal)
        repeatButton.setTitle(nil, for: .normal)
        repeatButton.addTarget(self, action: #selector(onCycleRepeat), for: .touchUpInside)
        repeatButton.enableSpringTap()

        let controlsRow = UIStackView(arrangedSubviews: [shuffleButton, prevButton, playButton, nextButton, repeatButton])
        controlsRow.axis = .horizontal
        controlsRow.alignment = .center
        controlsRow.distribution = .equalSpacing

        moodHeader.text = "Tự động phát theo tâm trạng"
        moodHeader.font = UIFont.systemFont(ofSize: 12, weight: .semibold)

        autoplayToggle.titleLabel?.font = UIFont.systemFont(ofSize: 11, weight: .bold)
        autoplayToggle.layer.cornerRadius = 11
        autoplayToggle.layer.borderWidth = 1
        autoplayToggle.contentEdgeInsets = UIEdgeInsets(top: 3, left: 9, bottom: 3, right: 9)
        autoplayToggle.addTarget(self, action: #selector(onToggleAutoplay), for: .touchUpInside)
        autoplayToggle.enableSpringTap()

        let moodHeadRow = UIStackView(arrangedSubviews: [moodHeader, autoplayToggle])
        moodHeadRow.axis = .horizontal
        moodHeadRow.alignment = .center
        moodHeadRow.distribution = .equalSpacing

        moodScroll.showsHorizontalScrollIndicator = false
        moodScroll.translatesAutoresizingMaskIntoConstraints = false
        let moodStack = UIStackView()
        moodStack.axis = .horizontal
        moodStack.spacing = 8
        moodStack.translatesAutoresizingMaskIntoConstraints = false
        moodScroll.addSubview(moodStack)

        for mood in MoodPreset.allCases {
            let b = UIButton(type: .system)
            b.setTitle(mood.label, for: .normal)
            b.titleLabel?.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
            b.layer.cornerRadius = 15
            b.layer.borderWidth = 1
            b.contentEdgeInsets = UIEdgeInsets(top: 6, left: 12, bottom: 6, right: 12)
            b.tag = MoodPreset.allCases.firstIndex(of: mood) ?? 0
            b.addTarget(self, action: #selector(onSelectMood(_:)), for: .touchUpInside)
            b.enableSpringTap()
            moodButtons[mood] = b
            moodStack.addArrangedSubview(b)
        }

        recHeader.text = "Gợi ý cho bạn"
        recHeader.font = UIFont.systemFont(ofSize: 15, weight: .bold)

        recScroll.showsHorizontalScrollIndicator = false
        recScroll.translatesAutoresizingMaskIntoConstraints = false
        recStack.axis = .horizontal
        recStack.spacing = 10
        recStack.translatesAutoresizingMaskIntoConstraints = false
        recScroll.addSubview(recStack)

        statusLabel.font = UIFont.systemFont(ofSize: 11.5)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 2

        let mainStack = UIStackView(arrangedSubviews: [
            topBar, artContainer, metaRow, lyricCard, seekSlider, timeRow, controlsRow, moodHeadRow, moodScroll, statusLabel, recHeader, recScroll
        ])
        mainStack.axis = .vertical
        mainStack.spacing = 8
        mainStack.setCustomSpacing(2, after: seekSlider)
        mainStack.setCustomSpacing(5, after: moodHeadRow)
        mainStack.setCustomSpacing(14, after: statusLabel)
        mainStack.setCustomSpacing(8, after: recHeader)
        mainStack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(mainStack)

        let screenH = UIScreen.main.bounds.height
        let artSize: CGFloat = screenH <= 580 ? 136 : (screenH <= 680 ? 168 : 228)

        NSLayoutConstraint.activate([
            mainStack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 8),
            mainStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 18),
            mainStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18),
            mainStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -20),

            artContainer.heightAnchor.constraint(equalToConstant: artSize),
            artworkImageView.widthAnchor.constraint(equalToConstant: artSize),
            artworkImageView.heightAnchor.constraint(equalToConstant: artSize),
            artworkImageView.centerXAnchor.constraint(equalTo: artContainer.centerXAnchor),
            artworkImageView.centerYAnchor.constraint(equalTo: artContainer.centerYAnchor),

            lyrStack.topAnchor.constraint(equalTo: lyricCard.topAnchor, constant: 7),
            lyrStack.bottomAnchor.constraint(equalTo: lyricCard.bottomAnchor, constant: -7),
            lyrStack.leadingAnchor.constraint(equalTo: lyricCard.leadingAnchor, constant: 10),
            lyrStack.trailingAnchor.constraint(equalTo: lyricCard.trailingAnchor, constant: -10),

            moodScroll.heightAnchor.constraint(equalToConstant: 32),
            moodStack.topAnchor.constraint(equalTo: moodScroll.topAnchor),
            moodStack.bottomAnchor.constraint(equalTo: moodScroll.bottomAnchor),
            moodStack.leadingAnchor.constraint(equalTo: moodScroll.leadingAnchor),
            moodStack.trailingAnchor.constraint(equalTo: moodScroll.trailingAnchor),

            recScroll.heightAnchor.constraint(equalToConstant: 156),
            recStack.topAnchor.constraint(equalTo: recScroll.topAnchor),
            recStack.bottomAnchor.constraint(equalTo: recScroll.bottomAnchor),
            recStack.leadingAnchor.constraint(equalTo: recScroll.leadingAnchor),
            recStack.trailingAnchor.constraint(equalTo: recScroll.trailingAnchor)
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
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        headerTitle.textColor = p.text
        sleepBadge.textColor = p.lyricHighlight
        titleLabel.textColor = p.text
        artistLabel.textColor = p.subText
        artworkImageView.backgroundColor = p.isDark ? UIColor(white: 0.14, alpha: 1.0) : UIColor(white: 0.88, alpha: 1.0)
        lyricCard.backgroundColor = p.card
        curLyricLabel.baseColor = p.subText
        curLyricLabel.highlightColor = p.lyricHighlight
        nextLyricLabel.textColor = p.subText
        seekSlider.minimumTrackTintColor = p.accent
        seekSlider.maximumTrackTintColor = p.isDark ? UIColor(white: 1.0, alpha: 0.22) : UIColor(white: 0.0, alpha: 0.15)
        curTimeLabel.textColor = p.subText
        durTimeLabel.textColor = p.subText
        prevButton.tintColor = p.text
        nextButton.tintColor = p.text
        playButton.backgroundColor = p.accent
        moodHeader.textColor = p.subText
        recHeader.textColor = p.text
        statusLabel.textColor = p.subText
        setNeedsStatusBarAppearanceUpdate()
        updateAmbientGradient(animated: true)
        syncModeButtons()
        syncFav()
        lastRecKey = ""
        refreshRecommendations()
    }

    private func animateArtworkScale(playing: Bool) {
        let target: CGAffineTransform = playing ? .identity : CGAffineTransform(scaleX: 0.86, y: 0.86)
        UIView.animate(withDuration: 0.45, delay: 0, usingSpringWithDamping: 0.72, initialSpringVelocity: 0.4, options: [.allowUserInteraction], animations: {
            self.artContainer.transform = target
            self.artContainer.layer.shadowOpacity = playing ? (self.theme.palette.isDark ? 0.50 : 0.26) : 0.18
        }, completion: nil)
    }

    @objc private func syncAllUI() {
        if let song = svc.currentSong {
            titleLabel.text = song.displayTitle
            artistLabel.text = song.displayArtist
        } else {
            titleLabel.text = "Chưa chọn bài"
            artistLabel.text = "Mở tab Thư viện để chọn nhạc"
        }
        playButton.setImage(svc.isPlaying ? PlayerIcons.pause() : PlayerIcons.play(), for: .normal)
        animateArtworkScale(playing: svc.isPlaying)

        let sleep = svc.sleepTimerLabel()
        sleepBadge.isHidden = (sleep == "Tắt")
        sleepBadge.text = "☾ \(sleep)"

        syncArtwork()
        syncLyrics()
        syncProgress()
        syncFav()
        syncStatus()
        syncModeButtons()
        refreshRecommendations()
        updateLyricDisplayLinkState()
    }

    @objc private func syncArtwork() {
        UIView.transition(with: artworkImageView, duration: 0.35, options: .transitionCrossDissolve, animations: {
            self.artworkImageView.image = self.svc.currentArtwork
        }, completion: nil)
        updateAmbientGradient(animated: true)
    }

    @objc private func syncLyrics() {
        let idx = svc.activeLyricIndex
        if idx >= 0 && idx < svc.lyrics.count {
            let line = svc.lyrics[idx]
            curLyricLabel.configure(line: line, isActive: true, curMs: svc.preciseCurrentTimeMs())
        } else if let first = svc.lyrics.first {
            curLyricLabel.configure(line: first, isActive: false, curMs: 0)
        } else {
            let fallback = svc.currentSong == nil ? "—" : "Bài này chưa có lời đồng bộ"
            curLyricLabel.setPlainText(fallback, highlighted: false)
        }
        nextLyricLabel.text = svc.nextLyricText() ?? ""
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

    private func syncModeButtons() {
        let p = theme.palette
        lockLyricButton.setTitle(svc.lockLyricsEnabled ? "Lời khóa: BẬT" : "Lời khóa: TẮT", for: .normal)
        lockLyricButton.backgroundColor = svc.lockLyricsEnabled ? p.accent : p.chipBg
        lockLyricButton.layer.borderColor = (svc.lockLyricsEnabled ? p.accent : p.border).cgColor
        lockLyricButton.setTitleColor(svc.lockLyricsEnabled ? .white : p.text, for: .normal)

        autoplayToggle.setTitle(svc.autoplayEnabled ? "BẬT" : "TẮT", for: .normal)
        autoplayToggle.backgroundColor = svc.autoplayEnabled ? UIColor(red: 0.13, green: 0.77, blue: 0.37, alpha: p.isDark ? 0.24 : 0.16) : p.chipBg
        autoplayToggle.layer.borderColor = (svc.autoplayEnabled ? UIColor(red: 0.13, green: 0.77, blue: 0.37, alpha: 0.65) : p.border).cgColor
        autoplayToggle.setTitleColor(svc.autoplayEnabled ? (p.isDark ? UIColor(red: 0.52, green: 0.94, blue: 0.67, alpha: 1.0) : UIColor(red: 0.08, green: 0.50, blue: 0.24, alpha: 1.0)) : p.subText, for: .normal)

        shuffleButton.tintColor = svc.shuffleEnabled ? p.accent : p.subText
        repeatButton.tintColor = svc.repeatMode == .off ? p.subText : p.accent
        repeatButton.alpha = svc.repeatMode == .one ? 1.0 : 0.9
        repeatButton.layer.borderWidth = svc.repeatMode == .one ? 1.0 : 0.0
        repeatButton.layer.borderColor = p.accent.cgColor
        repeatButton.layer.cornerRadius = 11

        for (mood, btn) in moodButtons {
            let active = (mood == svc.currentMood)
            btn.backgroundColor = active ? p.accent : p.chipBg
            btn.layer.borderColor = (active ? p.accent : p.border).cgColor
            btn.setTitleColor(active ? .white : p.text, for: .normal)
        }
    }

    // MARK: - Actions

    @objc private func onToggleLockLyrics() {
        svc.lockLyricsEnabled.toggle()
        syncModeButtons()
    }

    @objc private func onToggleAutoplay() {
        svc.autoplayEnabled.toggle()
        syncModeButtons()
    }

    @objc private func onToggleFav() {
        guard let vid = svc.currentSong?.video_id else { return }
        svc.toggleFavorite(vid)
    }

    @objc private func onOpenLyricsTab() {
        tabBarController?.selectedIndex = 1
    }

    @objc private func onPlayPause() {
        svc.togglePlayPause()
    }

    @objc private func onPrev() {
        svc.playPrevious()
    }

    @objc private func onNext() {
        svc.playNext()
    }

    @objc private func onToggleShuffle() {
        svc.shuffleEnabled.toggle()
        syncModeButtons()
    }

    @objc private func onCycleRepeat() {
        let nextRaw = (svc.repeatMode.rawValue + 1) % 3
        svc.repeatMode = RepeatMode(rawValue: nextRaw) ?? .all
        syncModeButtons()
    }

    @objc private func onSelectMood(_ sender: UIButton) {
        let all = MoodPreset.allCases
        if sender.tag >= 0 && sender.tag < all.count {
            svc.currentMood = all[sender.tag]
            syncModeButtons()
            lastRecKey = ""
            refreshRecommendations()
        }
    }

    private func refreshRecommendations() {
        let key = "\(svc.currentSong?.video_id ?? "none")|\(svc.currentMood.rawValue)|\(svc.availableIds.count)|\(svc.library.count)"
        if key == lastRecKey { return }
        lastRecKey = key

        let songs = svc.recommendedSongs(limit: 12)
        for v in recStack.arrangedSubviews {
            recStack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        recHeader.isHidden = songs.isEmpty
        recScroll.isHidden = songs.isEmpty
        let p = theme.palette
        let cache = CacheManager.shared

        for song in songs {
            let card = UIButton(type: .custom)
            card.translatesAutoresizingMaskIntoConstraints = false
            card.backgroundColor = p.card
            card.layer.cornerRadius = 12
            card.clipsToBounds = true
            card.accessibilityIdentifier = song.video_id
            card.widthAnchor.constraint(equalToConstant: 112).isActive = true
            card.heightAnchor.constraint(equalToConstant: 152).isActive = true
            card.addTarget(self, action: #selector(onTapRecommendation(_:)), for: .touchUpInside)
            card.enableSpringTap()

            let imgView = UIImageView()
            imgView.translatesAutoresizingMaskIntoConstraints = false
            imgView.backgroundColor = p.isDark ? UIColor(white: 0.16, alpha: 1.0) : UIColor(white: 0.86, alpha: 1.0)
            imgView.contentMode = .scaleAspectFill
            imgView.clipsToBounds = true
            imgView.layer.cornerRadius = 9
            imgView.isUserInteractionEnabled = false

            let tLbl = UILabel()
            tLbl.translatesAutoresizingMaskIntoConstraints = false
            tLbl.text = (cache.isCached(videoId: song.video_id) ? "● " : "") + song.displayTitle
            tLbl.textColor = p.text
            tLbl.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
            tLbl.numberOfLines = 1
            tLbl.isUserInteractionEnabled = false

            let aLbl = UILabel()
            aLbl.translatesAutoresizingMaskIntoConstraints = false
            aLbl.text = song.displayArtist
            aLbl.textColor = p.subText
            aLbl.font = UIFont.systemFont(ofSize: 10.5, weight: .regular)
            aLbl.numberOfLines = 1
            aLbl.isUserInteractionEnabled = false

            card.addSubview(imgView)
            card.addSubview(tLbl)
            card.addSubview(aLbl)

            NSLayoutConstraint.activate([
                imgView.topAnchor.constraint(equalTo: card.topAnchor, constant: 6),
                imgView.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 6),
                imgView.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -6),
                imgView.heightAnchor.constraint(equalToConstant: 100),

                tLbl.topAnchor.constraint(equalTo: imgView.bottomAnchor, constant: 6),
                tLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 7),
                tLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -7),

                aLbl.topAnchor.constraint(equalTo: tLbl.bottomAnchor, constant: 2),
                aLbl.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 7),
                aLbl.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -7)
            ])

            let vid = song.video_id
            svc.fetchThumbnail(videoId: vid) { img in
                imgView.image = img
            }
            recStack.addArrangedSubview(card)
        }
    }

    @objc private func onTapRecommendation(_ sender: UIButton) {
        guard let vid = sender.accessibilityIdentifier, !vid.isEmpty else { return }
        svc.loadAndPlay(videoId: vid)
        scrollView.setContentOffset(.zero, animated: true)
    }

    @objc private func onSeekDown() {
        isDraggingSlider = true
    }

    @objc private func onSeekChanged() {
        curTimeLabel.text = MusicPlayerService.formatTime(Double(seekSlider.value))
    }

    @objc private func onSeekUp() {
        isDraggingSlider = false
        svc.seek(to: Double(seekSlider.value))
    }
}
