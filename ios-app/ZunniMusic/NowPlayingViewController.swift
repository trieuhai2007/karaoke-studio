import UIKit

final class NowPlayingViewController: UIViewController {
    private let svc = MusicPlayerService.shared

    private let scrollView = UIScrollView()
    private let contentView = UIView()
    private let lockLyricButton = UIButton(type: .system)
    private let artworkImageView = UIImageView()
    private let titleLabel = UILabel()
    private let artistLabel = UILabel()
    private let favButton = UIButton(type: .system)
    private let lyricCard = UIView()
    private let curLyricLabel = UILabel()
    private let nextLyricLabel = UILabel()
    private let seekSlider = UISlider()
    private let curTimeLabel = UILabel()
    private let durTimeLabel = UILabel()
    private let shuffleButton = UIButton(type: .system)
    private let prevButton = UIButton(type: .system)
    private let playButton = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let repeatButton = UIButton(type: .system)
    private let moodScroll = UIScrollView()
    private var moodButtons: [MoodPreset: UIButton] = [:]
    private let statusLabel = UILabel()
    private var isDraggingSlider = false

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.06, green: 0.06, blue: 0.09, alpha: 1.0)
        setupGradientBackdrop()
        setupUI()
        observePlayer()
        syncAllUI()
    }

    private func setupGradientBackdrop() {
        let grad = CAGradientLayer()
        grad.colors = [
            UIColor(red: 0.22, green: 0.07, blue: 0.16, alpha: 1.0).cgColor,
            UIColor(red: 0.07, green: 0.07, blue: 0.11, alpha: 1.0).cgColor,
            UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 1.0).cgColor
        ]
        grad.frame = UIScreen.main.bounds
        view.layer.insertSublayer(grad, at: 0)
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

        let headerTitle = UILabel()
        headerTitle.text = "Zunni Music"
        headerTitle.textColor = .white
        headerTitle.font = UIFont.systemFont(ofSize: 17, weight: .bold)

        lockLyricButton.setTitle("Lời khóa: BẬT", for: .normal)
        lockLyricButton.titleLabel?.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
        lockLyricButton.layer.cornerRadius = 14
        lockLyricButton.layer.borderWidth = 1
        lockLyricButton.contentEdgeInsets = UIEdgeInsets(top: 5, left: 10, bottom: 5, right: 10)
        lockLyricButton.addTarget(self, action: #selector(onToggleLockLyrics), for: .touchUpInside)

        let topBar = UIStackView(arrangedSubviews: [headerTitle, lockLyricButton])
        topBar.axis = .horizontal
        topBar.alignment = .center
        topBar.distribution = .equalSpacing
        topBar.translatesAutoresizingMaskIntoConstraints = false

        artworkImageView.backgroundColor = UIColor(white: 0.14, alpha: 1.0)
        artworkImageView.contentMode = .scaleAspectFill
        artworkImageView.clipsToBounds = true
        artworkImageView.layer.cornerRadius = 14
        artworkImageView.translatesAutoresizingMaskIntoConstraints = false

        let artContainer = UIView()
        artContainer.translatesAutoresizingMaskIntoConstraints = false
        artContainer.layer.shadowColor = UIColor.black.cgColor
        artContainer.layer.shadowOpacity = 0.5
        artContainer.layer.shadowOffset = CGSize(width: 0, height: 10)
        artContainer.layer.shadowRadius = 18
        artContainer.addSubview(artworkImageView)

        titleLabel.text = "Chưa chọn bài"
        titleLabel.textColor = .white
        titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        titleLabel.numberOfLines = 1

        artistLabel.text = "Mở tab Thư viện để chọn nhạc"
        artistLabel.textColor = UIColor(white: 1.0, alpha: 0.68)
        artistLabel.font = UIFont.systemFont(ofSize: 14, weight: .regular)
        artistLabel.numberOfLines = 1

        let metaStack = UIStackView(arrangedSubviews: [titleLabel, artistLabel])
        metaStack.axis = .vertical
        metaStack.spacing = 2

        favButton.setTitle("♡", for: .normal)
        favButton.titleLabel?.font = UIFont.systemFont(ofSize: 24)
        favButton.setTitleColor(.white, for: .normal)
        favButton.widthAnchor.constraint(equalToConstant: 40).isActive = true
        favButton.addTarget(self, action: #selector(onToggleFav), for: .touchUpInside)

        let metaRow = UIStackView(arrangedSubviews: [metaStack, favButton])
        metaRow.axis = .horizontal
        metaRow.alignment = .center
        metaRow.spacing = 8
        metaRow.translatesAutoresizingMaskIntoConstraints = false

        lyricCard.backgroundColor = UIColor(white: 1.0, alpha: 0.07)
        lyricCard.layer.cornerRadius = 12
        lyricCard.translatesAutoresizingMaskIntoConstraints = false
        let tap = UITapGestureRecognizer(target: self, action: #selector(onOpenLyricsTab))
        lyricCard.addGestureRecognizer(tap)

        curLyricLabel.text = "—"
        curLyricLabel.textColor = UIColor(red: 1.0, green: 0.82, blue: 0.4, alpha: 1.0)
        curLyricLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        curLyricLabel.textAlignment = .center
        curLyricLabel.numberOfLines = 1

        nextLyricLabel.text = ""
        nextLyricLabel.textColor = UIColor(white: 1.0, alpha: 0.5)
        nextLyricLabel.font = UIFont.systemFont(ofSize: 12, weight: .regular)
        nextLyricLabel.textAlignment = .center
        nextLyricLabel.numberOfLines = 1

        let lyrStack = UIStackView(arrangedSubviews: [curLyricLabel, nextLyricLabel])
        lyrStack.axis = .vertical
        lyrStack.spacing = 2
        lyrStack.translatesAutoresizingMaskIntoConstraints = false
        lyricCard.addSubview(lyrStack)

        seekSlider.minimumTrackTintColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0)
        seekSlider.maximumTrackTintColor = UIColor(white: 1.0, alpha: 0.22)
        seekSlider.addTarget(self, action: #selector(onSeekDown), for: .touchDown)
        seekSlider.addTarget(self, action: #selector(onSeekChanged), for: .valueChanged)
        seekSlider.addTarget(self, action: #selector(onSeekUp), for: [.touchUpInside, .touchUpOutside, .touchCancel])

        curTimeLabel.text = "0:00"
        curTimeLabel.textColor = UIColor(white: 1.0, alpha: 0.6)
        curTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)

        durTimeLabel.text = "0:00"
        durTimeLabel.textColor = UIColor(white: 1.0, alpha: 0.6)
        durTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)

        let timeRow = UIStackView(arrangedSubviews: [curTimeLabel, durTimeLabel])
        timeRow.axis = .horizontal
        timeRow.distribution = .equalSpacing

        shuffleButton.setTitle("⇄", for: .normal)
        shuffleButton.titleLabel?.font = UIFont.systemFont(ofSize: 20, weight: .semibold)
        shuffleButton.addTarget(self, action: #selector(onToggleShuffle), for: .touchUpInside)

        prevButton.setTitle("⏮", for: .normal)
        prevButton.titleLabel?.font = UIFont.systemFont(ofSize: 28)
        prevButton.setTitleColor(.white, for: .normal)
        prevButton.addTarget(self, action: #selector(onPrev), for: .touchUpInside)

        playButton.setTitle("▶", for: .normal)
        playButton.titleLabel?.font = UIFont.systemFont(ofSize: 28, weight: .bold)
        playButton.setTitleColor(.white, for: .normal)
        playButton.backgroundColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0)
        playButton.layer.cornerRadius = 32
        playButton.widthAnchor.constraint(equalToConstant: 64).isActive = true
        playButton.heightAnchor.constraint(equalToConstant: 64).isActive = true
        playButton.addTarget(self, action: #selector(onPlayPause), for: .touchUpInside)

        nextButton.setTitle("⏭", for: .normal)
        nextButton.titleLabel?.font = UIFont.systemFont(ofSize: 28)
        nextButton.setTitleColor(.white, for: .normal)
        nextButton.addTarget(self, action: #selector(onNext), for: .touchUpInside)

        repeatButton.setTitle("↻", for: .normal)
        repeatButton.titleLabel?.font = UIFont.systemFont(ofSize: 20, weight: .semibold)
        repeatButton.addTarget(self, action: #selector(onCycleRepeat), for: .touchUpInside)

        let controlsRow = UIStackView(arrangedSubviews: [shuffleButton, prevButton, playButton, nextButton, repeatButton])
        controlsRow.axis = .horizontal
        controlsRow.alignment = .center
        controlsRow.distribution = .equalSpacing

        let moodHeader = UILabel()
        moodHeader.text = "Tự động phát theo tâm trạng"
        moodHeader.textColor = UIColor(white: 1.0, alpha: 0.65)
        moodHeader.font = UIFont.systemFont(ofSize: 12, weight: .semibold)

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
            moodButtons[mood] = b
            moodStack.addArrangedSubview(b)
        }

        statusLabel.textColor = UIColor(white: 1.0, alpha: 0.6)
        statusLabel.font = UIFont.systemFont(ofSize: 12)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 2

        let mainStack = UIStackView(arrangedSubviews: [
            topBar, artContainer, metaRow, lyricCard, seekSlider, timeRow, controlsRow, moodHeader, moodScroll, statusLabel
        ])
        mainStack.axis = .vertical
        mainStack.spacing = 12
        mainStack.setCustomSpacing(4, after: seekSlider)
        mainStack.setCustomSpacing(6, after: moodHeader)
        mainStack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(mainStack)

        let screenH = UIScreen.main.bounds.height
        let artSize: CGFloat = screenH <= 580 ? 170 : (screenH <= 680 ? 210 : 250)

        NSLayoutConstraint.activate([
            mainStack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 12),
            mainStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 18),
            mainStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18),
            mainStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -16),

            artContainer.heightAnchor.constraint(equalToConstant: artSize),
            artworkImageView.widthAnchor.constraint(equalToConstant: artSize),
            artworkImageView.heightAnchor.constraint(equalToConstant: artSize),
            artworkImageView.centerXAnchor.constraint(equalTo: artContainer.centerXAnchor),
            artworkImageView.centerYAnchor.constraint(equalTo: artContainer.centerYAnchor),

            lyrStack.topAnchor.constraint(equalTo: lyricCard.topAnchor, constant: 9),
            lyrStack.bottomAnchor.constraint(equalTo: lyricCard.bottomAnchor, constant: -9),
            lyrStack.leadingAnchor.constraint(equalTo: lyricCard.leadingAnchor, constant: 10),
            lyrStack.trailingAnchor.constraint(equalTo: lyricCard.trailingAnchor, constant: -10),

            moodScroll.heightAnchor.constraint(equalToConstant: 34),
            moodStack.topAnchor.constraint(equalTo: moodScroll.topAnchor),
            moodStack.bottomAnchor.constraint(equalTo: moodScroll.bottomAnchor),
            moodStack.leadingAnchor.constraint(equalTo: moodScroll.leadingAnchor),
            moodStack.trailingAnchor.constraint(equalTo: moodScroll.trailingAnchor)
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
    }

    @objc private func syncAllUI() {
        if let song = svc.currentSong {
            titleLabel.text = song.displayTitle
            artistLabel.text = song.displayArtist
        } else {
            titleLabel.text = "Chưa chọn bài"
            artistLabel.text = "Mở tab Thư viện để chọn nhạc"
        }
        playButton.setTitle(svc.isPlaying ? "❚❚" : "▶", for: .normal)
        syncArtwork()
        syncLyrics()
        syncProgress()
        syncFav()
        syncStatus()
        syncModeButtons()
    }

    @objc private func syncArtwork() {
        artworkImageView.image = svc.currentArtwork
    }

    @objc private func syncLyrics() {
        curLyricLabel.text = svc.activeLyricText() ?? (svc.lyrics.first?.text ?? (svc.currentSong == nil ? "—" : "Bài này chưa có lời đồng bộ"))
        nextLyricLabel.text = svc.nextLyricText() ?? ""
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
        let fav = svc.currentSong.map { svc.isFavorite($0.video_id) } ?? false
        favButton.setTitle(fav ? "♥" : "♡", for: .normal)
        favButton.setTitleColor(fav ? UIColor(red: 1.0, green: 0.3, blue: 0.43, alpha: 1.0) : .white, for: .normal)
    }

    @objc private func syncStatus() {
        statusLabel.text = svc.statusMessage
    }

    private func syncModeButtons() {
        let accent = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0)
        lockLyricButton.setTitle(svc.lockLyricsEnabled ? "Lời khóa: BẬT" : "Lời khóa: TẮT", for: .normal)
        lockLyricButton.backgroundColor = svc.lockLyricsEnabled ? accent : UIColor(white: 1.0, alpha: 0.08)
        lockLyricButton.layer.borderColor = (svc.lockLyricsEnabled ? accent : UIColor(white: 1.0, alpha: 0.2)).cgColor
        lockLyricButton.setTitleColor(.white, for: .normal)

        shuffleButton.setTitleColor(svc.shuffleEnabled ? accent : UIColor(white: 1.0, alpha: 0.55), for: .normal)
        repeatButton.setTitle(svc.repeatMode == .one ? "↻1" : "↻", for: .normal)
        repeatButton.setTitleColor(svc.repeatMode == .off ? UIColor(white: 1.0, alpha: 0.55) : accent, for: .normal)

        for (mood, btn) in moodButtons {
            let active = (mood == svc.currentMood)
            btn.backgroundColor = active ? accent : UIColor(white: 1.0, alpha: 0.08)
            btn.layer.borderColor = (active ? accent : UIColor(white: 1.0, alpha: 0.18)).cgColor
            btn.setTitleColor(.white, for: .normal)
        }
    }

    // MARK: - Actions

    @objc private func onToggleLockLyrics() {
        svc.lockLyricsEnabled.toggle()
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
        }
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
