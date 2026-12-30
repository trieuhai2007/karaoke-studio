import UIKit
import CoreMotion

final class NowPlayingViewController: UIViewController, UIGestureRecognizerDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared

    // 0 = Player (full-bleed), 1 = Lyrics (full-screen), 2 = Queue ∞ (full-screen)
    private var mode: Int = 0

    // Ambient full-screen blurred artwork backdrop + seamless masked hero cover
    private let bgGrad = CAGradientLayer()
    private let ambientArtView = UIImageView()
    private let ambientDimView = UIView()
    private let artworkStageView = UIView()
    private let artworkCardView = UIView()
    private let artworkView = UIImageView()
    private let artworkSheenLayer = CAGradientLayer()
    private let artAlphaMask = CAGradientLayer()
    private let topScrim = CAGradientLayer()
    private let panelFadeMask = CAGradientLayer()
    private let transitionBlurVeil = UIVisualEffectView(effect: UIBlurEffect(style: .dark))
    private let motionManager = CMMotionManager()
    private var artBaseScale: CGFloat = 1.0
    private var tiltNeutralPitch: Double?
    private var tiltNeutralRoll: Double?
    private var smoothTiltX: CGFloat = 0
    private var smoothTiltY: CGFloat = 0
    private var isMotionTiltActive = false
    private let ambientBlurCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 12
        c.totalCostLimit = 6 * 1024 * 1024
        return c
    }()

    // Tiny grabber pill + station kicker at very top (BitChord style)
    private let grabberBtn = UIButton(type: .custom)
    private let grabberPill = UIView()
    private let stationLabel = UILabel()

    // Mode 1 & 2 compact mini-header (thumb + title/artist + heart + more)
    private let miniHeader = UIView()
    private let miniThumb = UIImageView()
    private let miniTitle = UILabel()
    private let miniSub = UILabel()
    private let miniFavBtn = UIButton(type: .system)
    private let miniMoreBtn = UIButton(type: .system)

    // Mode 1 & 2 middle area (full-height borderless Lyrics or Queue — lazy mounted for instant open!)
    private let panelHost = UIView()
    private var lyricsVC: LyricsViewController?
    private var queueVC: QueueViewController?
    private let backdropColorCache: NSCache<NSString, UIColor> = {
        let c = NSCache<NSString, UIColor>()
        c.countLimit = 60
        return c
    }()

    // Mode 0 metadata + inline lyric teaser
    private let playerMetaBlock = UIStackView()
    private let titleLabel = UILabel()
    private let artistAlbumLabel = UILabel()
    private let favBtn = UIButton(type: .system)
    private let moreBtn = UIButton(type: .system)
    private let sleepStatusLbl = UILabel()
    private let teaserRow = UIView()
    private let curLyricLabel = WordSweepLabel()
    private let romanTeaserLbl = UILabel()

    // Shared bottom controls pinned cleanly to the bottom (BitChord style!)
    private let bottomControls = UIStackView()
    private let seekSlider = UISlider()
    private let curTimeLabel = UILabel()
    private let remTimeLabel = UILabel()
    private let prevBtn = UIButton(type: .system)
    private let playBtn = UIButton(type: .system)
    private let playSpinner = UIActivityIndicatorView(style: .whiteLarge)
    private let nextBtn = UIButton(type: .system)
    private let statusLabel = UILabel()
    private let lyricsIconBtn = UIButton(type: .system)
    private let instToggleBtn = UIButton(type: .system)
    private let queueIconBtn = UIButton(type: .system)

    private var artCardSizeConstraint: NSLayoutConstraint?
    private var modeMorphView: UIImageView?
    private var lyricDisplayLink: CADisplayLink?
    private var isVisible = false
    private var isDraggingSlider = false
    private var lastRenderedArtworkId: String?
    private weak var lastRenderedArtwork: UIImage?

    var onDismissPanProgress: ((CGFloat) -> Void)?
    var isShowingHeroArtwork: Bool { return mode == 0 && svc.currentArtwork != nil }
    func heroArtworkFrame(in targetView: UIView) -> CGRect {
        view.layoutIfNeeded()
        let raw = artworkStageView.convert(artworkCardView.frame, to: targetView)
        if raw.width > 40 && raw.height > 40 {
            return raw
        }
        let s = min(targetView.bounds.width - 64, 292)
        return CGRect(x: (targetView.bounds.width - s) * 0.5, y: 74, width: s, height: s)
    }
    func setArtworkHiddenForHero(_ hidden: Bool) {
        if hidden {
            stopMotionTilt(resetTransform: false)
            artworkCardView.layer.transform = CATransform3DIdentity
            artworkCardView.alpha = 1.0
            artworkView.alpha = 1.0
            artworkStageView.alpha = 1.0
        }
        let shouldHide = hidden || (mode != 0)
        artworkStageView.isHidden = shouldHide
        artworkCardView.isHidden = shouldHide
        artworkView.isHidden = shouldHide
        if !hidden {
            updateMotionTiltState()
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    deinit {
        stopMotionTilt(resetTransform: false)
        stopLyricDisplayLink()
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        setupBackdrop()
        setupTopGrabber()
        setupMiniHeader()
        setupPanelHost()
        setupBottomArea()
        // Keep all foreground chrome strictly in front of the tilted 3D artwork plane
        grabberBtn.layer.zPosition = 520
        stationLabel.layer.zPosition = 520
        miniHeader.layer.zPosition = 520
        panelHost.layer.zPosition = 520
        playerMetaBlock.layer.zPosition = 520
        bottomControls.layer.zPosition = 520
        observePlayer()
        applyTheme()
        syncAllUI()
        applyMode(0, animated: false)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        bgGrad.frame = view.bounds
        let availH = max(180, artworkStageView.bounds.height - 16)
        let cardSize = max(180, min(view.bounds.width - 64, availH))
        artCardSizeConstraint?.constant = cardSize
        artworkCardView.layer.shadowPath = UIBezierPath(
            roundedRect: CGRect(x: 0, y: 0, width: cardSize, height: cardSize),
            cornerRadius: 18
        ).cgPath
        artworkSheenLayer.frame = CGRect(x: 0, y: 0, width: cardSize, height: cardSize)
        topScrim.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: 90)
        panelFadeMask.frame = panelHost.bounds
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isVisible = true
        updateLyricDisplayLinkState()
        updateMotionTiltState()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        isVisible = false
        stopLyricDisplayLink()
        stopMotionTilt(resetTransform: true)
    }

    // MARK: - Backdrop (luxurious Apple Music-style pre-blurred artwork glow)

    private func setupBackdrop() {
        bgGrad.locations = [0.0, 0.45, 1.0]
        bgGrad.zPosition = -600
        view.layer.insertSublayer(bgGrad, at: 0)

        ambientArtView.translatesAutoresizingMaskIntoConstraints = false
        ambientArtView.contentMode = .scaleAspectFill
        ambientArtView.clipsToBounds = true
        ambientArtView.alpha = 0.0
        ambientArtView.layer.zPosition = -550
        view.addSubview(ambientArtView)

        ambientDimView.translatesAutoresizingMaskIntoConstraints = false
        ambientDimView.backgroundColor = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 0.36)
        ambientDimView.layer.zPosition = -500
        view.addSubview(ambientDimView)

        NSLayoutConstraint.activate([
            ambientArtView.topAnchor.constraint(equalTo: view.topAnchor),
            ambientArtView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ambientArtView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            ambientArtView.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            ambientDimView.topAnchor.constraint(equalTo: view.topAnchor),
            ambientDimView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ambientDimView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            ambientDimView.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])

        // Floating 3D rounded card stage (surrounded by pre-blurred ambient glow on all 4 sides)
        artworkStageView.translatesAutoresizingMaskIntoConstraints = false
        artworkStageView.clipsToBounds = false
        artworkStageView.backgroundColor = .clear
        artworkStageView.layer.zPosition = 0
        view.addSubview(artworkStageView)

        artworkCardView.translatesAutoresizingMaskIntoConstraints = false
        artworkCardView.backgroundColor = .clear
        artworkCardView.clipsToBounds = false
        artworkCardView.layer.cornerRadius = 18
        artworkCardView.layer.shadowColor = UIColor.black.cgColor
        artworkCardView.layer.shadowOpacity = 0.55
        artworkCardView.layer.shadowRadius = 26
        artworkCardView.layer.shadowOffset = CGSize(width: 0, height: 18)
        artworkStageView.addSubview(artworkCardView)

        let sizeCons = artworkCardView.widthAnchor.constraint(equalToConstant: 280)
        artCardSizeConstraint = sizeCons
        NSLayoutConstraint.activate([
            artworkCardView.centerXAnchor.constraint(equalTo: artworkStageView.centerXAnchor),
            artworkCardView.centerYAnchor.constraint(equalTo: artworkStageView.centerYAnchor),
            sizeCons,
            artworkCardView.heightAnchor.constraint(equalTo: artworkCardView.widthAnchor)
        ])

        artworkView.translatesAutoresizingMaskIntoConstraints = false
        artworkView.contentMode = .scaleAspectFill
        artworkView.clipsToBounds = true
        artworkView.backgroundColor = UIColor(white: 1.0, alpha: 0.06)
        artworkView.layer.cornerRadius = 18
        artworkView.layer.borderWidth = 0.5
        artworkView.layer.borderColor = UIColor(white: 1.0, alpha: 0.18).cgColor
        artworkCardView.addSubview(artworkView)

        NSLayoutConstraint.activate([
            artworkView.topAnchor.constraint(equalTo: artworkCardView.topAnchor),
            artworkView.bottomAnchor.constraint(equalTo: artworkCardView.bottomAnchor),
            artworkView.leadingAnchor.constraint(equalTo: artworkCardView.leadingAnchor),
            artworkView.trailingAnchor.constraint(equalTo: artworkCardView.trailingAnchor)
        ])

        artworkSheenLayer.colors = [
            UIColor(white: 1.0, alpha: 0.0).cgColor,
            UIColor(white: 1.0, alpha: 0.24).cgColor,
            UIColor(white: 1.0, alpha: 0.0).cgColor
        ]
        artworkSheenLayer.locations = [0.15, 0.5, 0.85]
        artworkSheenLayer.startPoint = CGPoint(x: 0.15, y: 0.05)
        artworkSheenLayer.endPoint = CGPoint(x: 0.85, y: 0.95)
        artworkSheenLayer.opacity = 0.0
        artworkView.layer.addSublayer(artworkSheenLayer)

        topScrim.colors = [
            UIColor(white: 0.0, alpha: 0.36).cgColor,
            UIColor(white: 0.0, alpha: 0.0).cgColor
        ]
        topScrim.locations = [0.0, 1.0]
        topScrim.zPosition = 500
        view.layer.addSublayer(topScrim)

        transitionBlurVeil.translatesAutoresizingMaskIntoConstraints = false
        transitionBlurVeil.alpha = 0.0
        transitionBlurVeil.isUserInteractionEnabled = false
        transitionBlurVeil.layer.zPosition = 510
        view.addSubview(transitionBlurVeil)
        NSLayoutConstraint.activate([
            transitionBlurVeil.topAnchor.constraint(equalTo: view.topAnchor),
            transitionBlurVeil.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            transitionBlurVeil.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            transitionBlurVeil.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
    }

    private func updateAmbientGradient() {
        let top: UIColor
        if let vid = svc.currentSong?.video_id, let cached = backdropColorCache.object(forKey: vid as NSString) {
            top = cached
        } else if let vid = svc.currentSong?.video_id, let extracted = svc.currentArtwork?.tintedBackdropColor(dark: true) {
            backdropColorCache.setObject(extracted, forKey: vid as NSString)
            top = extracted
        } else {
            top = UIColor(red: 0.11, green: 0.11, blue: 0.14, alpha: 1.0)
        }
        let bot = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 1.0)
        bgGrad.colors = [top.cgColor, top.cgColor, bot.cgColor]

        guard let vid = svc.currentSong?.video_id, let art = svc.currentArtwork else {
            UIView.animate(withDuration: 0.35) { self.ambientArtView.alpha = 0.0 }
            return
        }
        if let cachedBlur = ambientBlurCache.object(forKey: vid as NSString) {
            UIView.transition(with: ambientArtView, duration: 0.48, options: .transitionCrossDissolve, animations: {
                self.ambientArtView.image = cachedBlur
                self.ambientArtView.alpha = 0.92
            }, completion: nil)
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let blurred = art.blurredAmbientBackdrop()
            DispatchQueue.main.async {
                guard let self = self, let blurred = blurred else { return }
                let cost = Int(blurred.size.width * blurred.size.height * blurred.scale * blurred.scale * 4)
                self.ambientBlurCache.setObject(blurred, forKey: vid as NSString, cost: cost)
                guard self.svc.currentSong?.video_id == vid else { return }
                UIView.transition(with: self.ambientArtView, duration: 0.55, options: .transitionCrossDissolve, animations: {
                    self.ambientArtView.image = blurred
                    self.ambientArtView.alpha = 0.92
                }, completion: nil)
            }
        }
    }

    // MARK: - Top Grabber

    private func setupTopGrabber() {
        grabberBtn.translatesAutoresizingMaskIntoConstraints = false
        grabberBtn.addTarget(self, action: #selector(onDismiss), for: .touchUpInside)
        view.addSubview(grabberBtn)

        grabberPill.translatesAutoresizingMaskIntoConstraints = false
        grabberPill.layer.cornerRadius = 2.5
        grabberPill.isUserInteractionEnabled = false
        grabberBtn.addSubview(grabberPill)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            grabberBtn.topAnchor.constraint(equalTo: guide.topAnchor, constant: 2),
            grabberBtn.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            grabberBtn.widthAnchor.constraint(equalToConstant: 90),
            grabberBtn.heightAnchor.constraint(equalToConstant: 24),

            grabberPill.centerXAnchor.constraint(equalTo: grabberBtn.centerXAnchor),
            grabberPill.centerYAnchor.constraint(equalTo: grabberBtn.centerYAnchor),
            grabberPill.widthAnchor.constraint(equalToConstant: 38),
            grabberPill.heightAnchor.constraint(equalToConstant: 5)
        ])

        stationLabel.translatesAutoresizingMaskIntoConstraints = false
        stationLabel.font = UIFont.systemFont(ofSize: 11.5, weight: .semibold)
        stationLabel.textColor = UIColor(white: 1.0, alpha: 0.85)
        stationLabel.textAlignment = .center
        stationLabel.isHidden = true
        view.addSubview(stationLabel)
        NSLayoutConstraint.activate([
            stationLabel.topAnchor.constraint(equalTo: grabberBtn.bottomAnchor, constant: 0),
            stationLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor)
        ])

        let pan = UIPanGestureRecognizer(target: self, action: #selector(handleDismissPan(_:)))
        pan.delegate = self
        view.addGestureRecognizer(pan)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
        if isDraggingSlider { return false }
        let sliderPoint = pan.location(in: seekSlider)
        if seekSlider.bounds.insetBy(dx: -12, dy: -20).contains(sliderPoint) {
            return false
        }
        let vel = pan.velocity(in: view)
        // Only start vertical downward drag
        guard vel.y > 0 && abs(vel.y) > abs(vel.x) * 1.15 else { return false }
        // In Lyrics / Queue modes, only allow pan-to-dismiss from upper header/grabber (don't fight table scroll)
        if mode != 0 {
            let loc = pan.location(in: view)
            return loc.y < panelHost.frame.minY + 12
        }
        return true
    }

    @objc private func handleDismissPan(_ pan: UIPanGestureRecognizer) {
        let rawDy = pan.translation(in: view).y
        let dy = rawDy < 0 ? rawDy * 0.12 : rawDy
        let posDy = max(0, rawDy)
        let vy = pan.velocity(in: view).y
        let frac = max(0.0, 1.0 - posDy / max(1, view.bounds.height))
        let subtleScale = 1.0 - min(0.028, posDy / 4200.0)
        switch pan.state {
        case .changed:
            view.transform = CGAffineTransform(translationX: 0, y: dy).scaledBy(x: subtleScale, y: subtleScale)
            onDismissPanProgress?(frac)
        case .ended, .cancelled:
            if posDy > 125 || vy > 620 {
                dismiss(animated: true)
            } else {
                UIView.animate(withDuration: 0.30, delay: 0, usingSpringWithDamping: 0.84, initialSpringVelocity: 0.45, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
                    self.view.transform = .identity
                    self.onDismissPanProgress?(1.0)
                }, completion: nil)
            }
        default:
            break
        }
    }

    // MARK: - Compact Mini Header (shown in Lyrics & Queue modes)

    private func setupMiniHeader() {
        miniHeader.translatesAutoresizingMaskIntoConstraints = false
        miniHeader.isHidden = true
        view.addSubview(miniHeader)

        miniThumb.layer.cornerRadius = 7
        miniThumb.clipsToBounds = true
        miniThumb.contentMode = .scaleAspectFill
        miniThumb.widthAnchor.constraint(equalToConstant: 44).isActive = true
        miniThumb.heightAnchor.constraint(equalToConstant: 44).isActive = true
        miniThumb.isUserInteractionEnabled = true
        miniThumb.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onReturnToPlayer)))

        miniTitle.font = UIFont.systemFont(ofSize: 15.5, weight: .bold)
        miniTitle.numberOfLines = 1
        miniSub.font = UIFont.systemFont(ofSize: 12.5)
        miniSub.numberOfLines = 1
        let textCol = UIStackView(arrangedSubviews: [miniTitle, miniSub])
        textCol.axis = .vertical
        textCol.spacing = 1
        textCol.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onReturnToPlayer)))

        miniFavBtn.setImage(TabIcons.heartOutline(), for: .normal)
        miniFavBtn.widthAnchor.constraint(equalToConstant: 34).isActive = true
        miniFavBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        miniFavBtn.addTarget(self, action: #selector(onToggleFav), for: .touchUpInside)

        miniMoreBtn.setImage(TabIcons.more(), for: .normal)
        miniMoreBtn.widthAnchor.constraint(equalToConstant: 34).isActive = true
        miniMoreBtn.heightAnchor.constraint(equalToConstant: 34).isActive = true
        miniMoreBtn.addTarget(self, action: #selector(onMore), for: .touchUpInside)

        let row = UIStackView(arrangedSubviews: [miniThumb, textCol, miniFavBtn, miniMoreBtn])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        miniHeader.addSubview(row)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            miniHeader.topAnchor.constraint(equalTo: guide.topAnchor, constant: 26),
            miniHeader.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            miniHeader.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),
            miniHeader.heightAnchor.constraint(equalToConstant: 50),

            row.topAnchor.constraint(equalTo: miniHeader.topAnchor),
            row.bottomAnchor.constraint(equalTo: miniHeader.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: miniHeader.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: miniHeader.trailingAnchor)
        ])
    }

    // MARK: - Full-Height Seamless Panel Host (Lyrics / Queue)

    private func setupPanelHost() {
        panelHost.translatesAutoresizingMaskIntoConstraints = false
        panelHost.backgroundColor = .clear
        panelHost.isHidden = true
        // Soft top & bottom fade mask so scrolling Lyrics & Queue melt cleanly into the blurred artwork glow
        panelFadeMask.colors = [
            UIColor(white: 1.0, alpha: 0.0).cgColor,
            UIColor(white: 1.0, alpha: 1.0).cgColor,
            UIColor(white: 1.0, alpha: 1.0).cgColor,
            UIColor(white: 1.0, alpha: 0.0).cgColor
        ]
        panelFadeMask.locations = [0.0, 0.06, 0.90, 1.0]
        panelHost.layer.mask = panelFadeMask
        view.addSubview(panelHost)
    }

    private func ensureLyricsMounted() -> LyricsViewController {
        if let vc = lyricsVC { return vc }
        let vc = LyricsViewController()
        vc.embeddedMode = true
        addChild(vc)
        vc.view.translatesAutoresizingMaskIntoConstraints = false
        panelHost.addSubview(vc.view)
        vc.didMove(toParent: self)
        NSLayoutConstraint.activate([
            vc.view.topAnchor.constraint(equalTo: panelHost.topAnchor),
            vc.view.leadingAnchor.constraint(equalTo: panelHost.leadingAnchor),
            vc.view.trailingAnchor.constraint(equalTo: panelHost.trailingAnchor),
            vc.view.bottomAnchor.constraint(equalTo: panelHost.bottomAnchor)
        ])
        lyricsVC = vc
        return vc
    }

    private func ensureQueueMounted() -> QueueViewController {
        if let vc = queueVC { return vc }
        let vc = QueueViewController()
        addChild(vc)
        vc.view.translatesAutoresizingMaskIntoConstraints = false
        panelHost.addSubview(vc.view)
        vc.didMove(toParent: self)
        NSLayoutConstraint.activate([
            vc.view.topAnchor.constraint(equalTo: panelHost.topAnchor),
            vc.view.leadingAnchor.constraint(equalTo: panelHost.leadingAnchor),
            vc.view.trailingAnchor.constraint(equalTo: panelHost.trailingAnchor),
            vc.view.bottomAnchor.constraint(equalTo: panelHost.bottomAnchor)
        ])
        queueVC = vc
        return vc
    }

    // MARK: - Bottom Controls (BitChord clean layout pinned to bottom)

    private func setupBottomArea() {
        // Mode 0 metadata + inline word-level teaser
        titleLabel.font = UIFont.systemFont(ofSize: 22, weight: .bold)
        titleLabel.numberOfLines = 1
        artistAlbumLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        artistAlbumLabel.numberOfLines = 1
        artistAlbumLabel.isUserInteractionEnabled = true
        artistAlbumLabel.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onOpenArtist)))

        sleepStatusLbl.font = UIFont.systemFont(ofSize: 11, weight: .semibold)
        sleepStatusLbl.isHidden = true

        let metaText = UIStackView(arrangedSubviews: [titleLabel, artistAlbumLabel, sleepStatusLbl])
        metaText.axis = .vertical
        metaText.spacing = 2

        favBtn.setImage(TabIcons.heartOutline(), for: .normal)
        favBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        favBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        favBtn.addTarget(self, action: #selector(onToggleFav), for: .touchUpInside)
        favBtn.enableSpringTap()

        moreBtn.setImage(TabIcons.more(), for: .normal)
        moreBtn.widthAnchor.constraint(equalToConstant: 36).isActive = true
        moreBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        moreBtn.addTarget(self, action: #selector(onMore), for: .touchUpInside)
        moreBtn.enableSpringTap()

        let metaRow = UIStackView(arrangedSubviews: [metaText, favBtn, moreBtn])
        metaRow.axis = .horizontal
        metaRow.alignment = .center
        metaRow.spacing = 4

        // Minimal inline lyric teaser (NO heavy rounded box!)
        teaserRow.backgroundColor = .clear
        teaserRow.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onToggleLyrics)))

        curLyricLabel.font = UIFont.systemFont(ofSize: 14.5, weight: .semibold)
        curLyricLabel.textAlignment = .left
        curLyricLabel.numberOfLines = 1
        curLyricLabel.setPlainText("", highlighted: false)

        romanTeaserLbl.font = UIFont.systemFont(ofSize: 11.5, weight: .medium)
        romanTeaserLbl.numberOfLines = 1
        romanTeaserLbl.isHidden = true

        let teaserStack = UIStackView(arrangedSubviews: [curLyricLabel, romanTeaserLbl])
        teaserStack.axis = .vertical
        teaserStack.spacing = 1
        teaserStack.translatesAutoresizingMaskIntoConstraints = false
        teaserRow.addSubview(teaserStack)
        NSLayoutConstraint.activate([
            teaserStack.topAnchor.constraint(equalTo: teaserRow.topAnchor, constant: 2),
            teaserStack.bottomAnchor.constraint(equalTo: teaserRow.bottomAnchor, constant: -2),
            teaserStack.leadingAnchor.constraint(equalTo: teaserRow.leadingAnchor),
            teaserStack.trailingAnchor.constraint(equalTo: teaserRow.trailingAnchor)
        ])

        playerMetaBlock.axis = .vertical
        playerMetaBlock.spacing = 10
        playerMetaBlock.addArrangedSubview(metaRow)
        playerMetaBlock.addArrangedSubview(teaserRow)

        // Sleek seek bar + elapsed / -remaining
        seekSlider.addTarget(self, action: #selector(onSeekDown), for: .touchDown)
        seekSlider.addTarget(self, action: #selector(onSeekChanged), for: .valueChanged)
        seekSlider.addTarget(self, action: #selector(onSeekUp), for: [.touchUpInside, .touchUpOutside, .touchCancel])
        if let clear = makeClearThumb() {
            seekSlider.setThumbImage(clear, for: .normal)
        }
        if let pill = makePillSliderThumb() {
            seekSlider.setThumbImage(pill, for: .highlighted)
        }

        curTimeLabel.text = "0:00"
        curTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        remTimeLabel.text = "-0:00"
        remTimeLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)

        let timeRow = UIStackView(arrangedSubviews: [curTimeLabel, remTimeLabel])
        timeRow.axis = .horizontal
        timeRow.distribution = .equalSpacing

        // Clean minimal transport buttons (BitChord style — NO big red circle!)
        prevBtn.setImage(PlayerIcons.prev(), for: .normal)
        prevBtn.widthAnchor.constraint(equalToConstant: 56).isActive = true
        prevBtn.heightAnchor.constraint(equalToConstant: 56).isActive = true
        prevBtn.addTarget(self, action: #selector(onPrev), for: .touchUpInside)
        prevBtn.enableSpringTap()

        playBtn.setImage(PlayerIcons.playLarge(), for: .normal)
        playBtn.widthAnchor.constraint(equalToConstant: 64).isActive = true
        playBtn.heightAnchor.constraint(equalToConstant: 64).isActive = true
        playBtn.addTarget(self, action: #selector(onPlayPause), for: .touchUpInside)
        playBtn.enableSpringTap()

        playSpinner.translatesAutoresizingMaskIntoConstraints = false
        playSpinner.color = .white
        playSpinner.hidesWhenStopped = true
        playSpinner.transform = CGAffineTransform(scaleX: 0.78, y: 0.78)
        playSpinner.isUserInteractionEnabled = false
        playBtn.addSubview(playSpinner)
        NSLayoutConstraint.activate([
            playSpinner.centerXAnchor.constraint(equalTo: playBtn.centerXAnchor),
            playSpinner.centerYAnchor.constraint(equalTo: playBtn.centerYAnchor)
        ])

        nextBtn.setImage(PlayerIcons.next(), for: .normal)
        nextBtn.widthAnchor.constraint(equalToConstant: 56).isActive = true
        nextBtn.heightAnchor.constraint(equalToConstant: 56).isActive = true
        nextBtn.addTarget(self, action: #selector(onNext), for: .touchUpInside)
        nextBtn.enableSpringTap()

        let transportRow = UIStackView(arrangedSubviews: [prevBtn, playBtn, nextBtn])
        transportRow.axis = .horizontal
        transportRow.alignment = .center
        transportRow.distribution = .equalSpacing
        transportRow.layoutMargins = UIEdgeInsets(top: 0, left: 26, bottom: 0, right: 26)
        transportRow.isLayoutMarginsRelativeArrangement = true

        statusLabel.font = UIFont.systemFont(ofSize: 11)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 1

        // Compact icon-only bottom bar (Lyrics left, Queue ∞ right)
        lyricsIconBtn.setImage(TabIcons.lyricsBubble(), for: .normal)
        lyricsIconBtn.layer.cornerRadius = 10
        lyricsIconBtn.widthAnchor.constraint(equalToConstant: 44).isActive = true
        lyricsIconBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        lyricsIconBtn.addTarget(self, action: #selector(onToggleLyrics), for: .touchUpInside)
        lyricsIconBtn.enableSpringTap()

        instToggleBtn.titleLabel?.font = UIFont.systemFont(ofSize: 12.5, weight: .semibold)
        instToggleBtn.titleLabel?.adjustsFontSizeToFitWidth = true
        instToggleBtn.titleLabel?.minimumScaleFactor = 0.85
        instToggleBtn.setContentHuggingPriority(.required, for: .horizontal)
        instToggleBtn.setContentCompressionResistancePriority(.required, for: .horizontal)
        instToggleBtn.layer.cornerRadius = 15
        instToggleBtn.layer.borderWidth = 0.6
        instToggleBtn.contentEdgeInsets = UIEdgeInsets(top: 5, left: 14, bottom: 5, right: 14)
        instToggleBtn.heightAnchor.constraint(equalToConstant: 30).isActive = true
        instToggleBtn.addTarget(self, action: #selector(onToggleInstrumental), for: .touchUpInside)
        instToggleBtn.enableSpringTap()

        queueIconBtn.setImage(TabIcons.queueInfinity(), for: .normal)
        queueIconBtn.layer.cornerRadius = 10
        queueIconBtn.widthAnchor.constraint(equalToConstant: 44).isActive = true
        queueIconBtn.heightAnchor.constraint(equalToConstant: 36).isActive = true
        queueIconBtn.addTarget(self, action: #selector(onToggleQueue), for: .touchUpInside)
        queueIconBtn.enableSpringTap()

        let footerRow = UIStackView(arrangedSubviews: [lyricsIconBtn, UIView(), instToggleBtn, UIView(), queueIconBtn])
        footerRow.axis = .horizontal
        footerRow.alignment = .center
        footerRow.distribution = .equalCentering

        bottomControls.axis = .vertical
        bottomControls.spacing = 10
        bottomControls.setCustomSpacing(16, after: playerMetaBlock)
        bottomControls.setCustomSpacing(2, after: seekSlider)
        bottomControls.setCustomSpacing(10, after: timeRow)
        bottomControls.setCustomSpacing(2, after: statusLabel)
        bottomControls.addArrangedSubview(playerMetaBlock)
        bottomControls.addArrangedSubview(seekSlider)
        bottomControls.addArrangedSubview(timeRow)
        bottomControls.addArrangedSubview(transportRow)
        bottomControls.addArrangedSubview(statusLabel)
        bottomControls.addArrangedSubview(footerRow)
        bottomControls.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bottomControls)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            artworkStageView.topAnchor.constraint(equalTo: stationLabel.bottomAnchor, constant: 4),
            artworkStageView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            artworkStageView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            artworkStageView.bottomAnchor.constraint(equalTo: bottomControls.topAnchor, constant: -10),

            panelHost.topAnchor.constraint(equalTo: miniHeader.bottomAnchor, constant: 10),
            panelHost.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            panelHost.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            panelHost.bottomAnchor.constraint(equalTo: bottomControls.topAnchor, constant: -10),

            bottomControls.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 22),
            bottomControls.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -22),
            bottomControls.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -10)
        ])
    }

    private func makeClearThumb() -> UIImage? {
        let sz = CGSize(width: 1, height: 1)
        UIGraphicsBeginImageContextWithOptions(sz, false, 0)
        let img = UIGraphicsGetImageFromCurrentImageContext()
        UIGraphicsEndImageContext()
        return img
    }

    private func makePillSliderThumb() -> UIImage? {
        let sz = CGSize(width: 10, height: 14)
        UIGraphicsBeginImageContextWithOptions(sz, false, 0)
        UIColor.white.setFill()
        UIBezierPath(roundedRect: CGRect(origin: .zero, size: sz), cornerRadius: 5).fill()
        let img = UIGraphicsGetImageFromCurrentImageContext()
        UIGraphicsEndImageContext()
        return img
    }

    // MARK: - Mode Switching (silky Apple Fade + Soft Blur Veil!)

    private func applyMode(_ newMode: Int, animated: Bool) {
        let prevMode = mode
        mode = newMode
        let isPlayer = (mode == 0)
        let isLyrics = (mode == 1)
        let isQueue = (mode == 2)

        if isLyrics {
            let lvc = ensureLyricsMounted()
            lvc.setActive(true)
            lvc.view.isHidden = false
            queueVC?.view.isHidden = true
        } else if isQueue {
            lyricsVC?.setActive(false)
            lyricsVC?.view.isHidden = true
            let qvc = ensureQueueMounted()
            qvc.view.isHidden = false
        } else {
            lyricsVC?.setActive(false)
            lyricsVC?.view.isHidden = true
            queueVC?.view.isHidden = true
        }

        artworkCardView.layer.removeAllAnimations()
        artworkView.layer.removeAllAnimations()
        panelHost.layer.removeAllAnimations()
        miniHeader.layer.removeAllAnimations()
        playerMetaBlock.layer.removeAllAnimations()
        transitionBlurVeil.layer.removeAllAnimations()
        modeMorphView?.removeFromSuperview()
        modeMorphView = nil

        self.syncBottomIcons()

        if !animated || prevMode == newMode {
            self.playerMetaBlock.isHidden = !isPlayer
            self.playerMetaBlock.alpha = 1.0
            self.miniHeader.isHidden = isPlayer
            self.miniHeader.alpha = 1.0
            self.miniHeader.transform = .identity
            self.miniThumb.isHidden = false
            self.panelHost.isHidden = isPlayer
            self.panelHost.alpha = 1.0
            self.panelHost.transform = .identity
            self.artworkStageView.isHidden = !isPlayer
            self.artworkStageView.alpha = isPlayer ? 1.0 : 0.0
            self.artworkCardView.isHidden = !isPlayer
            self.artworkCardView.alpha = isPlayer ? 1.0 : 0.0
            self.artworkCardView.layer.transform = CATransform3DMakeScale(self.artBaseScale, self.artBaseScale, 1.0)
            self.artworkView.isHidden = !isPlayer
            self.artworkView.alpha = isPlayer ? 1.0 : 0.0
            self.artworkView.layer.transform = CATransform3DIdentity
            self.ambientDimView.backgroundColor = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: isPlayer ? 0.30 : 0.44)
            self.stationLabel.isHidden = !isPlayer || (self.svc.activeStationName == nil)
            self.syncStatus()
            self.topScrim.opacity = isPlayer ? 1.0 : 0.0
            if isPlayer {
                self.syncArtworkElevation(animated: false)
            }
            updateLyricDisplayLinkState()
            return
        }

        // Bring subtle blur veil just behind controls during crossfade for smooth frosted feel
        view.bringSubviewToFront(transitionBlurVeil)
        view.bringSubviewToFront(grabberBtn)
        view.bringSubviewToFront(miniHeader)
        view.bringSubviewToFront(panelHost)
        view.bringSubviewToFront(bottomControls)

        transitionBlurVeil.alpha = 0.0
        UIView.animate(withDuration: 0.12, delay: 0, options: [.curveEaseIn, .beginFromCurrentState, .allowUserInteraction], animations: {
            self.transitionBlurVeil.alpha = 0.28
        }, completion: { _ in
            UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction], animations: {
                self.transitionBlurVeil.alpha = 0.0
            }, completion: nil)
        })

        self.stationLabel.isHidden = !isPlayer || (self.svc.activeStationName == nil)
        self.syncStatus()

        if isPlayer {
            self.playerMetaBlock.isHidden = false
            self.playerMetaBlock.alpha = 0.0
            self.artworkStageView.isHidden = false
            self.artworkStageView.alpha = 1.0
            self.artworkCardView.isHidden = false
            self.artworkCardView.alpha = 0.0
            self.artworkCardView.layer.transform = CATransform3DMakeScale(0.92, 0.92, 1.0)
            self.artworkView.isHidden = false
            self.artworkView.alpha = 1.0
            self.topScrim.opacity = 1.0
            UIView.animate(withDuration: 0.28, delay: 0, options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction], animations: {
                self.artworkCardView.alpha = 1.0
                self.artworkCardView.layer.transform = CATransform3DMakeScale(self.artBaseScale, self.artBaseScale, 1.0)
                self.playerMetaBlock.alpha = 1.0
                self.miniHeader.alpha = 0.0
                self.panelHost.alpha = 0.0
                self.panelHost.transform = CGAffineTransform(scaleX: 0.975, y: 0.975)
                self.ambientDimView.backgroundColor = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 0.30)
            }, completion: { _ in
                if self.mode == 0 {
                    self.miniHeader.isHidden = true
                    self.miniHeader.alpha = 1.0
                    self.panelHost.isHidden = true
                    self.panelHost.alpha = 1.0
                    self.panelHost.transform = .identity
                    self.updateMotionTiltState()
                }
            })
        } else {
            self.stopMotionTilt(resetTransform: false)
            self.miniThumb.isHidden = false
            self.miniHeader.isHidden = false
            self.miniHeader.alpha = 0.0
            self.miniHeader.transform = CGAffineTransform(translationX: 0, y: 6)
            self.panelHost.isHidden = false
            self.panelHost.alpha = 0.0
            self.panelHost.transform = CGAffineTransform(scaleX: 0.975, y: 0.975)
            self.topScrim.opacity = 0.0
            UIView.animate(withDuration: 0.26, delay: 0, options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction], animations: {
                self.artworkCardView.alpha = 0.0
                self.artworkCardView.layer.transform = CATransform3DMakeScale(0.90, 0.90, 1.0)
                self.playerMetaBlock.alpha = 0.0
                self.miniHeader.alpha = 1.0
                self.miniHeader.transform = .identity
                self.panelHost.alpha = 1.0
                self.panelHost.transform = .identity
                self.ambientDimView.backgroundColor = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: 0.44)
            }, completion: { _ in
                if self.mode != 0 {
                    self.artworkStageView.isHidden = true
                    self.artworkCardView.isHidden = true
                    self.artworkCardView.layer.transform = CATransform3DIdentity
                    self.artworkView.isHidden = true
                    self.playerMetaBlock.isHidden = true
                    self.playerMetaBlock.alpha = 1.0
                }
            })
        }
        updateLyricDisplayLinkState()
    }

    @objc private func onReturnToPlayer() { applyMode(0, animated: true) }
    @objc private func onToggleLyrics() { applyMode(mode == 1 ? 0 : 1, animated: true) }
    @objc private func onToggleQueue() { applyMode(mode == 2 ? 0 : 2, animated: true) }

    // MARK: - Player Observers

    private func observePlayer() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(syncAllUI), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncAllUI), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncArtwork), name: .zmArtworkUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncLyrics), name: .zmLyricChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncProgress), name: .zmProgressUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncStatus), name: .zmStatusMessage, object: nil)
        nc.addObserver(self, selector: #selector(syncStatus), name: .zmBufferingChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncStation), name: .zmStationChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncFav), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func applyTheme() {
        let p = theme.nowPlayingPalette
        view.backgroundColor = p.bg
        grabberPill.backgroundColor = UIColor(white: 1.0, alpha: 0.42)
        titleLabel.textColor = p.text
        artistAlbumLabel.textColor = p.subText
        sleepStatusLbl.textColor = p.lyricHighlight
        miniTitle.textColor = p.text
        miniSub.textColor = p.subText
        miniMoreBtn.tintColor = p.text
        moreBtn.tintColor = p.text
        curLyricLabel.baseColor = p.subText
        curLyricLabel.highlightColor = p.text
        romanTeaserLbl.textColor = p.subText
        seekSlider.minimumTrackTintColor = UIColor(white: 1.0, alpha: 0.88)
        seekSlider.maximumTrackTintColor = UIColor(white: 1.0, alpha: 0.22)
        curTimeLabel.textColor = p.subText
        remTimeLabel.textColor = p.subText
        prevBtn.tintColor = p.text
        playBtn.tintColor = p.text
        nextBtn.tintColor = p.text
        statusLabel.textColor = p.subText
        updateAmbientGradient()
        syncFav()
        syncBottomIcons()
        setNeedsStatusBarAppearanceUpdate()
    }

    private func syncBottomIcons() {
        let p = theme.nowPlayingPalette
        let activeBg = UIColor(white: 1.0, alpha: 0.20)
        lyricsIconBtn.backgroundColor = mode == 1 ? activeBg : .clear
        lyricsIconBtn.tintColor = mode == 1 ? p.text : p.subText
        queueIconBtn.backgroundColor = mode == 2 ? activeBg : .clear
        queueIconBtn.tintColor = mode == 2 ? p.text : p.subText

        let instOn = svc.instrumentalMode
        instToggleBtn.setTitle(instOn ? "♪ Instrumental" : "Gốc · Beat", for: .normal)
        instToggleBtn.backgroundColor = instOn ? p.accent.withAlphaComponent(0.92) : UIColor(white: 1.0, alpha: 0.12)
        instToggleBtn.layer.borderColor = (instOn ? p.accent : UIColor(white: 1.0, alpha: 0.24)).cgColor
        instToggleBtn.setTitleColor(instOn ? .white : p.text.withAlphaComponent(0.86), for: .normal)
    }

    private func updateLyricDisplayLinkState() {
        let shouldRun = isVisible && mode == 0 && svc.isPlaying && !svc.lyrics.isEmpty && UIApplication.shared.applicationState == .active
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
        stopMotionTilt(resetTransform: true)
    }

    @objc private func onAppDidBecomeActive() {
        updateLyricDisplayLinkState()
        updateMotionTiltState()
        if isVisible && mode == 0 { onLyricDisplayTick() }
    }

    // MARK: - CoreMotion 3D Artwork Tilt (Web mouse-tilt ported to device gyroscope)

    private func updateMotionTiltState() {
        let shouldRun = isVisible
            && mode == 0
            && !artworkView.isHidden
            && (svc.isPlaying || svc.currentSong == nil)
            && UIApplication.shared.applicationState == .active
            && !UIAccessibility.isReduceMotionEnabled
            && motionManager.isDeviceMotionAvailable

        if shouldRun {
            guard !isMotionTiltActive else { return }
            isMotionTiltActive = true
            tiltNeutralPitch = nil
            tiltNeutralRoll = nil
            smoothTiltX = 0
            smoothTiltY = 0
            motionManager.deviceMotionUpdateInterval = 1.0 / 30.0
            motionManager.startDeviceMotionUpdates(to: .main) { [weak self] motion, _ in
                guard let self = self, let motion = motion else { return }
                self.handleDeviceMotion(motion)
            }
        } else {
            stopMotionTilt(resetTransform: !artworkView.isHidden && mode == 0)
        }
    }

    private func stopMotionTilt(resetTransform: Bool) {
        if isMotionTiltActive || motionManager.isDeviceMotionActive {
            motionManager.stopDeviceMotionUpdates()
        }
        isMotionTiltActive = false
        tiltNeutralPitch = nil
        tiltNeutralRoll = nil
        smoothTiltX = 0
        smoothTiltY = 0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        artworkSheenLayer.opacity = 0.0
        ambientArtView.layer.transform = CATransform3DIdentity
        artworkCardView.layer.shadowOffset = CGSize(width: 0, height: 18)
        if resetTransform {
            artworkCardView.layer.transform = CATransform3DMakeScale(artBaseScale, artBaseScale, 1.0)
        }
        CATransaction.commit()
    }

    private func handleDeviceMotion(_ motion: CMDeviceMotion) {
        guard isMotionTiltActive, mode == 0, !artworkCardView.isHidden else { return }
        let att = motion.attitude
        if tiltNeutralPitch == nil || tiltNeutralRoll == nil {
            tiltNeutralPitch = att.pitch
            tiltNeutralRoll = att.roll
        } else {
            // Gently drift neutral center so changing hand posture re-centers naturally
            tiltNeutralPitch = tiltNeutralPitch! + (att.pitch - tiltNeutralPitch!) * 0.008
            tiltNeutralRoll = tiltNeutralRoll! + (att.roll - tiltNeutralRoll!) * 0.008
        }
        let maxRad = 0.40
        let nx = max(-1.0, min(1.0, (att.roll - tiltNeutralRoll!) / maxRad))
        let ny = max(-1.0, min(1.0, (att.pitch - tiltNeutralPitch!) / maxRad))

        smoothTiltX += (CGFloat(nx) - smoothTiltX) * 0.16
        smoothTiltY += (CGFloat(ny) - smoothTiltY) * 0.16

        let maxAngle = CGFloat(13.0 * Double.pi / 180.0)
        var t = CATransform3DIdentity
        t.m34 = -1.0 / 520.0
        t = CATransform3DScale(t, artBaseScale, artBaseScale, 1.0)
        t = CATransform3DRotate(t, smoothTiltX * maxAngle, 0, 1, 0)
        t = CATransform3DRotate(t, -smoothTiltY * maxAngle, 1, 0, 0)

        let bgParallax = CATransform3DScale(
            CATransform3DMakeTranslation(-smoothTiltX * 10.0, -smoothTiltY * 8.0, 0),
            1.08,
            1.08,
            1.0
        )

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        artworkCardView.layer.transform = t
        artworkCardView.layer.shadowOffset = CGSize(
            width: -smoothTiltX * 14.0,
            height: 18.0 - smoothTiltY * 12.0
        )
        ambientArtView.layer.transform = bgParallax
        artworkSheenLayer.opacity = 0.28
        artworkSheenLayer.startPoint = CGPoint(x: 0.15 - smoothTiltX * 0.28, y: 0.05 - smoothTiltY * 0.28)
        artworkSheenLayer.endPoint = CGPoint(x: 0.85 - smoothTiltX * 0.28, y: 0.95 - smoothTiltY * 0.28)
        CATransaction.commit()
    }

    @objc private func syncAllUI() {
        let t = svc.currentSong?.displayTitle ?? "Chưa chọn bài"
        let sub = svc.currentSong == nil ? "Chọn nhạc từ Khám phá hoặc Thư viện" : svc.currentArtistAlbumText()
        titleLabel.text = t
        artistAlbumLabel.text = sub
        miniTitle.text = t
        miniSub.text = svc.currentSong?.displayArtist ?? ""
        syncPlayButtonVisual()
        syncArtworkElevation(animated: isVisible)
        syncBottomIcons()
        syncSleepStatus()
        syncStation()
        syncArtwork()
        syncLyrics()
        syncProgress()
        syncFav()
        syncStatus()
    }

    private func syncSleepStatus() {
        let s = svc.sleepTimerLabel()
        sleepStatusLbl.isHidden = (s == "Tắt")
        sleepStatusLbl.text = s == "Tắt" ? nil : "☾ Hẹn giờ tắt: \(s)"
    }

    @objc private func syncStation() {
        if let st = svc.activeStationName, !st.isEmpty {
            stationLabel.text = "Đang phát \(st)"
            stationLabel.isHidden = (mode != 0)
        } else {
            stationLabel.isHidden = true
        }
    }

    @objc private func syncArtwork() {
        let vid = svc.currentSong?.video_id
        let art = svc.currentArtwork
        if vid == lastRenderedArtworkId && art === lastRenderedArtwork {
            return
        }
        lastRenderedArtworkId = vid
        lastRenderedArtwork = art
        UIView.transition(with: artworkView, duration: 0.35, options: .transitionCrossDissolve, animations: {
            self.artworkView.image = art
        }, completion: nil)
        miniThumb.image = art
        updateAmbientGradient()
    }

    @objc private func syncLyrics() {
        let idx = svc.activeLyricIndex
        if idx >= 0 && idx < svc.lyrics.count {
            let line = svc.lyrics[idx]
            curLyricLabel.configure(line: line, isActive: true, curMs: svc.preciseCurrentTimeMs())
            if svc.romanizationEnabled, let r = line.romanization, !r.isEmpty {
                romanTeaserLbl.text = r
                romanTeaserLbl.isHidden = false
            } else {
                romanTeaserLbl.isHidden = true
            }
        } else if let first = svc.lyrics.first {
            curLyricLabel.configure(line: first, isActive: false, curMs: 0)
            romanTeaserLbl.isHidden = true
        } else {
            curLyricLabel.setPlainText(svc.currentSong == nil ? "" : "Chưa có lời đồng bộ", highlighted: false)
            romanTeaserLbl.isHidden = true
        }
        updateLyricDisplayLinkState()
    }

    @objc private func syncProgress() {
        guard !isDraggingSlider else { return }
        if svc.duration > 0 {
            seekSlider.maximumValue = Float(svc.duration)
            seekSlider.value = Float(svc.currentTime)
            let rem = max(0, svc.duration - svc.currentTime)
            remTimeLabel.text = "-\(MusicPlayerService.formatTime(rem))"
        } else {
            seekSlider.maximumValue = 1
            seekSlider.value = 0
            remTimeLabel.text = "-0:00"
        }
        curTimeLabel.text = MusicPlayerService.formatTime(svc.currentTime)
        syncSleepStatus()
    }

    @objc private func syncFav() {
        let p = theme.nowPlayingPalette
        let fav = svc.currentSong.map { svc.isFavorite($0.video_id) } ?? false
        let img = fav ? TabIcons.heartFill() : TabIcons.heartOutline()
        let tint = fav ? p.accent : p.text
        favBtn.setImage(img, for: .normal)
        favBtn.tintColor = tint
        miniFavBtn.setImage(img, for: .normal)
        miniFavBtn.tintColor = tint
    }

    private func syncArtworkElevation(animated: Bool) {
        guard mode == 0, !artworkCardView.isHidden else { return }
        let elevated = svc.isPlaying || svc.currentSong == nil
        artBaseScale = elevated ? 1.0 : 0.85
        let targetAlpha: CGFloat = elevated ? 1.0 : 0.92
        let targetShadowOpacity: Float = elevated ? 0.55 : 0.30
        let targetShadowRadius: CGFloat = elevated ? 26 : 14
        let targetDim = UIColor(red: 0.04, green: 0.04, blue: 0.06, alpha: elevated ? 0.30 : 0.38)
        updateMotionTiltState()
        let block = {
            if !self.isMotionTiltActive {
                self.artworkCardView.layer.transform = CATransform3DMakeScale(self.artBaseScale, self.artBaseScale, 1.0)
            }
            self.artworkCardView.layer.shadowOpacity = targetShadowOpacity
            self.artworkCardView.layer.shadowRadius = targetShadowRadius
            self.artworkView.alpha = targetAlpha
            self.ambientDimView.backgroundColor = targetDim
        }
        if animated {
            UIView.animate(withDuration: 0.38, delay: 0, usingSpringWithDamping: 0.82, initialSpringVelocity: 0.3, options: [.allowUserInteraction, .beginFromCurrentState], animations: block, completion: nil)
        } else {
            block()
        }
    }

    private func syncPlayButtonVisual() {
        if svc.isBuffering && svc.currentSong != nil {
            playBtn.setImage(nil, for: .normal)
            if !playSpinner.isAnimating { playSpinner.startAnimating() }
        } else {
            playSpinner.stopAnimating()
            playBtn.setImage(svc.isPlaying ? PlayerIcons.pauseLarge() : PlayerIcons.playLarge(), for: .normal)
        }
    }

    @objc private func syncStatus() {
        syncPlayButtonVisual()
        var text = svc.isBuffering && svc.statusMessage.isEmpty ? "Đang tải nhạc..." : svc.statusMessage
        if text.isEmpty && svc.isCrossfadeSuppressedForAlbum {
            text = "Phát nguyên bản Album (tạm tắt Crossfade)"
        }
        statusLabel.text = text
        statusLabel.isHidden = (mode != 0 || text.isEmpty)
    }

    // MARK: - Actions

    @objc private func onDismiss() { dismiss(animated: true) }
    @objc private func onToggleFav() {
        guard let vid = svc.currentSong?.video_id else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        svc.toggleFavorite(vid)
        if svc.isFavorite(vid) {
            favBtn.zmPopBounce(scale: 1.24)
            miniFavBtn.zmPopBounce(scale: 1.24)
        }
    }
    @objc private func onPlayPause() {
        playBtn.zmPopBounce(scale: 1.12)
        svc.togglePlayPause()
    }
    @objc private func onPrev() { svc.playPrevious() }
    @objc private func onNext() { svc.playNext() }
    @objc private func onToggleInstrumental() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        svc.instrumentalMode.toggle()
        UIView.animate(withDuration: 0.22, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.syncBottomIcons()
        }, completion: nil)
        instToggleBtn.zmPopBounce(scale: 1.08)
    }

    @objc private func onOpenArtist() {
        guard let song = svc.currentSong,
              let artist = svc.findArtist(named: song.displayArtist) else { return }
        let presenter = presentingViewController
        dismiss(animated: true) {
            guard let tabs = presenter as? MainTabBarController ?? (UIApplication.shared.keyWindow?.rootViewController as? MainTabBarController),
                  let nav = tabs.selectedViewController as? UINavigationController else { return }
            let vc = MediaDetailViewController(kind: .artist, title: artist.name, subtitle: "\(artist.songs.count) bài hát", representativeId: artist.representativeId, songs: artist.songs)
            vc.onOpenNowPlaying = { [weak tabs] in tabs?.presentNowPlaying() }
            nav.setNavigationBarHidden(false, animated: false)
            nav.pushViewController(vc, animated: true)
        }
    }

    @objc private func onMore() {
        guard let song = svc.currentSong else { return }
        let menu = NowPlayingMenuViewController(
            song: song,
            artwork: artworkView.image,
            host: self,
            onOpenArtist: { [weak self] in self?.onOpenArtist() },
            onShowSleepTimer: { [weak self] in self?.showSleepTimerPicker() },
            onSyncBottomIcons: { [weak self] in self?.syncBottomIcons() },
            onSyncLyrics: { [weak self] in self?.syncLyrics() }
        )
        present(menu, animated: false)
    }

    private func showSleepTimerPicker() {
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
                self?.syncSleepStatus()
            })
        }
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    @objc private func onSeekDown() {
        isDraggingSlider = true
        if let pill = makePillSliderThumb() {
            seekSlider.setThumbImage(pill, for: .normal)
        }
        UIView.animate(withDuration: 0.14, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.seekSlider.transform = CGAffineTransform(scaleX: 1.0, y: 1.55)
        }, completion: nil)
    }
    @objc private func onSeekChanged() {
        let cur = Double(seekSlider.value)
        curTimeLabel.text = MusicPlayerService.formatTime(cur)
        if svc.duration > 0 {
            remTimeLabel.text = "-\(MusicPlayerService.formatTime(max(0, svc.duration - cur)))"
        }
    }
    @objc private func onSeekUp() {
        isDraggingSlider = false
        if let clear = makeClearThumb() {
            seekSlider.setThumbImage(clear, for: .normal)
        }
        UIView.animate(withDuration: 0.24, delay: 0, usingSpringWithDamping: 0.72, initialSpringVelocity: 0.4, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
            self.seekSlider.transform = .identity
        }, completion: nil)
        svc.seek(to: Double(seekSlider.value))
    }
}
