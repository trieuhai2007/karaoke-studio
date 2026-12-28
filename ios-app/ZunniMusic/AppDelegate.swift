import UIKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private var mainTabs: MainTabBarController?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let win = UIWindow(frame: UIScreen.main.bounds)
        win.backgroundColor = .black
        let tabs = MainTabBarController()
        mainTabs = tabs
        win.rootViewController = tabs
        win.makeKeyAndVisible()
        self.window = win

        MusicPlayerService.shared.refreshCatalog()
        return true
    }
}

/// Shared-element Hero Zoom + ~95% Apple Music Card Sheet animator for Now Playing.
private final class NowPlayingSlideAnimator: NSObject, UIViewControllerAnimatedTransitioning {
    private let presenting: Bool
    private weak var tabs: MainTabBarController?
    private let sourceArtFrame: CGRect
    private let artworkImage: UIImage?

    init(presenting: Bool, tabs: MainTabBarController?, sourceArtFrame: CGRect, artworkImage: UIImage?) {
        self.presenting = presenting
        self.tabs = tabs
        self.sourceArtFrame = sourceArtFrame
        self.artworkImage = artworkImage
    }

    func transitionDuration(using transitionContext: UIViewControllerContextTransitioning?) -> TimeInterval {
        return presenting ? 0.40 : 0.32
    }

    func animateTransition(using transitionContext: UIViewControllerContextTransitioning) {
        let container = transitionContext.containerView
        let topGap: CGFloat = 20
        let finalBounds = container.bounds
        let sheetFrame = CGRect(x: 0, y: topGap, width: finalBounds.width, height: finalBounds.height - topGap)
        let heroTargetFrame = CGRect(x: 0, y: topGap, width: finalBounds.width, height: sheetFrame.height * 0.64)

        if presenting, let toVC = transitionContext.viewController(forKey: .to) as? NowPlayingViewController,
           let toView = transitionContext.view(forKey: .to) {
            toView.frame = sheetFrame.offsetBy(dx: 0, dy: finalBounds.height)
            toView.layer.cornerRadius = 14
            toView.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
            toView.clipsToBounds = true
            container.addSubview(toView)

            // Hero artwork snapshot flying from 46x46 Mini-Player -> full-bleed Now Playing top
            let heroView: UIImageView?
            if let img = artworkImage, sourceArtFrame.width > 10 {
                let iv = UIImageView(image: img)
                iv.frame = sourceArtFrame
                iv.contentMode = .scaleAspectFill
                iv.clipsToBounds = true
                iv.layer.cornerRadius = 5
                container.addSubview(iv)
                toVC.setArtworkHiddenForHero(true)
                heroView = iv
            } else {
                heroView = nil
            }

            UIView.animate(
                withDuration: transitionDuration(using: transitionContext),
                delay: 0,
                usingSpringWithDamping: 0.88,
                initialSpringVelocity: 0.4,
                options: [.curveEaseOut],
                animations: {
                    toView.frame = sheetFrame
                    heroView?.frame = heroTargetFrame
                    heroView?.layer.cornerRadius = 14
                    heroView?.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
                    self.tabs?.applyBackdropProgress(1.0)
                },
                completion: { finished in
                    toVC.setArtworkHiddenForHero(false)
                    if let hv = heroView {
                        UIView.animate(withDuration: 0.10, animations: {
                            hv.alpha = 0
                        }, completion: { _ in
                            hv.removeFromSuperview()
                            transitionContext.completeTransition(finished)
                        })
                    } else {
                        transitionContext.completeTransition(finished)
                    }
                }
            )
        } else if !presenting, let fromVC = transitionContext.viewController(forKey: .from) as? NowPlayingViewController,
                  let fromView = transitionContext.view(forKey: .from) {
            let visualFrame = fromView.frame
            if fromView.transform != .identity {
                fromView.transform = .identity
                fromView.frame = visualFrame
            }
            let heroView: UIImageView?
            if let img = artworkImage, sourceArtFrame.width > 10, fromVC.isShowingHeroArtwork {
                let currentArtFrame = CGRect(
                    x: visualFrame.minX,
                    y: visualFrame.minY,
                    width: visualFrame.width,
                    height: sheetFrame.height * 0.64
                )
                let iv = UIImageView(image: img)
                iv.frame = currentArtFrame
                iv.contentMode = .scaleAspectFill
                iv.clipsToBounds = true
                iv.layer.cornerRadius = 14
                iv.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
                container.addSubview(iv)
                fromVC.setArtworkHiddenForHero(true)
                heroView = iv
            } else {
                heroView = nil
            }

            UIView.animate(
                withDuration: transitionDuration(using: transitionContext),
                delay: 0,
                usingSpringWithDamping: 0.90,
                initialSpringVelocity: 0.25,
                options: [.curveEaseInOut],
                animations: {
                    fromView.frame = sheetFrame.offsetBy(dx: 0, dy: finalBounds.height)
                    heroView?.frame = self.sourceArtFrame
                    heroView?.layer.cornerRadius = 5
                    self.tabs?.applyBackdropProgress(0.0)
                },
                completion: { finished in
                    heroView?.removeFromSuperview()
                    fromView.removeFromSuperview()
                    self.tabs?.applyBackdropProgress(0.0)
                    transitionContext.completeTransition(finished)
                }
            )
        } else {
            transitionContext.completeTransition(true)
        }
    }
}

final class MainTabBarController: UITabBarController, UIViewControllerTransitioningDelegate, UITabBarControllerDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let miniBar = UIView()
    private let miniBlur = UIVisualEffectView(effect: UIBlurEffect(style: .extraLight))
    private let miniTopBorder = UIView()
    private let miniProgressTrack = UIView()
    private let miniProgressFill = UIView()
    private let miniArtWrap = UIView()
    private let miniArt = UIImageView()
    private let miniTextStack = UIStackView()
    private let miniTitle = UILabel()
    private let miniSub = UILabel()
    private let miniPlay = UIButton(type: .system)
    private let miniSpinner = UIActivityIndicatorView(style: .gray)
    private let miniNext = UIButton(type: .system)
    private let modalDimView = UIView()
    private var restingMiniArtFrame: CGRect = .zero

    deinit { NotificationCenter.default.removeObserver(self) }

    override func viewDidLoad() {
        super.viewDidLoad()

        // Apple Music iOS 12 3-tab order: Thư viện | Khám phá | Tìm kiếm
        let libVC = LibraryViewController()
        libVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        libVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        let libNav = UINavigationController(rootViewController: libVC)
        libNav.tabBarItem = UITabBarItem(title: "Thư viện", image: TabIcons.library(), selectedImage: TabIcons.libraryFilled())
        libNav.tabBarItem.tag = 0
        libNav.setNavigationBarHidden(true, animated: false)

        let homeVC = HomeViewController()
        homeVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        homeVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        let homeNav = UINavigationController(rootViewController: homeVC)
        homeNav.tabBarItem = UITabBarItem(title: "Khám phá", image: TabIcons.home(), selectedImage: TabIcons.homeFilled())
        homeNav.tabBarItem.tag = 1
        homeNav.setNavigationBarHidden(true, animated: false)
        homeVC.onOpenAlbum = { [weak self, weak homeNav] name, songs in
            let rep = songs.first
            let vc = MediaDetailViewController(kind: .album, title: name, subtitle: rep?.displayArtist ?? "", representativeId: rep?.video_id, songs: songs)
            vc.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
            homeNav?.setNavigationBarHidden(false, animated: true)
            homeNav?.pushViewController(vc, animated: true)
        }
        homeVC.onOpenFeaturedPlaylist = { [weak self, weak homeNav] pl, songs in
            let cover = EditorialCovers.cover(for: pl)
            let vc = MediaDetailViewController(
                kind: .playlist,
                title: pl.title,
                subtitle: pl.subtitle,
                representativeId: songs.first?.video_id,
                songs: songs,
                customCoverImage: cover,
                featuredPlaylist: pl
            )
            vc.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
            homeNav?.setNavigationBarHidden(false, animated: true)
            homeNav?.pushViewController(vc, animated: true)
        }

        let searchVC = SearchViewController()
        searchVC.asTabRoot = true
        searchVC.onSelectSong = { [weak self] in self?.presentNowPlaying() }
        let searchNav = UINavigationController(rootViewController: searchVC)
        searchNav.tabBarItem = UITabBarItem(title: "Tìm kiếm", image: TabIcons.search(), selectedImage: TabIcons.searchFilled())
        searchNav.tabBarItem.tag = 2
        searchNav.setNavigationBarHidden(true, animated: false)

        viewControllers = [libNav, homeNav, searchNav]
        delegate = self
        setupMiniPlayer()

        modalDimView.backgroundColor = UIColor(white: 0.0, alpha: 0.42)
        modalDimView.alpha = 0
        modalDimView.isUserInteractionEnabled = false
        modalDimView.frame = view.bounds
        modalDimView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(modalDimView)

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmBufferingChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniArtwork), name: .zmArtworkUpdated, object: nil)
        nc.addObserver(self, selector: #selector(updateMiniProgress), name: .zmProgressUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTabTheme), name: .zmThemeChanged, object: nil)

        applyTabTheme()
        syncMiniPlayer()
    }

    private func setupMiniPlayer() {
        // Exact Apple Music iOS 12 62pt frosted-glass Mini-Player bar flush above Tab Bar
        miniBar.translatesAutoresizingMaskIntoConstraints = false
        miniBar.backgroundColor = .clear
        let miniTap = UITapGestureRecognizer(target: self, action: #selector(onTapMiniBar))
        let swipeLeft = UISwipeGestureRecognizer(target: self, action: #selector(onSwipeMiniNext))
        swipeLeft.direction = .left
        let swipeRight = UISwipeGestureRecognizer(target: self, action: #selector(onSwipeMiniPrev))
        swipeRight.direction = .right
        miniTap.require(toFail: swipeLeft)
        miniTap.require(toFail: swipeRight)
        miniBar.addGestureRecognizer(miniTap)
        miniBar.addGestureRecognizer(swipeLeft)
        miniBar.addGestureRecognizer(swipeRight)
        view.addSubview(miniBar)

        miniBlur.translatesAutoresizingMaskIntoConstraints = false
        miniBlur.layer.cornerRadius = ZM.Radius.l
        miniBlur.clipsToBounds = true
        miniBar.addSubview(miniBlur)
        miniBar.layer.cornerRadius = ZM.Radius.l
        miniBar.layer.borderWidth = ZM.hairline
        miniBar.layer.shadowColor = UIColor.black.cgColor
        miniBar.layer.shadowOpacity = 0.16
        miniBar.layer.shadowRadius = 12
        miniBar.layer.shadowOffset = CGSize(width: 0, height: 4)
        miniProgressTrack.isUserInteractionEnabled = false
        miniProgressFill.isUserInteractionEnabled = false
        miniBlur.contentView.addSubview(miniProgressTrack)
        miniBlur.contentView.addSubview(miniProgressFill)

        miniTopBorder.translatesAutoresizingMaskIntoConstraints = false
        miniTopBorder.isHidden = true
        miniBar.addSubview(miniTopBorder)

        miniArtWrap.translatesAutoresizingMaskIntoConstraints = false
        miniArtWrap.layer.shadowColor = UIColor.black.cgColor
        miniArtWrap.layer.shadowOpacity = 0.16
        miniArtWrap.layer.shadowOffset = CGSize(width: 0, height: 2)
        miniArtWrap.layer.shadowRadius = 4
        miniArtWrap.widthAnchor.constraint(equalToConstant: 46).isActive = true
        miniArtWrap.heightAnchor.constraint(equalToConstant: 46).isActive = true

        miniArt.translatesAutoresizingMaskIntoConstraints = false
        miniArt.layer.cornerRadius = 5
        miniArt.clipsToBounds = true
        miniArt.contentMode = .scaleAspectFill
        miniArtWrap.addSubview(miniArt)
        NSLayoutConstraint.activate([
            miniArt.topAnchor.constraint(equalTo: miniArtWrap.topAnchor),
            miniArt.bottomAnchor.constraint(equalTo: miniArtWrap.bottomAnchor),
            miniArt.leadingAnchor.constraint(equalTo: miniArtWrap.leadingAnchor),
            miniArt.trailingAnchor.constraint(equalTo: miniArtWrap.trailingAnchor)
        ])

        miniTitle.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
        miniTitle.numberOfLines = 1
        miniSub.font = UIFont.systemFont(ofSize: 11.5, weight: .regular)
        miniSub.numberOfLines = 1
        miniSub.isHidden = true

        miniTextStack.axis = .vertical
        miniTextStack.spacing = 1
        miniTextStack.alignment = .fill
        miniTextStack.addArrangedSubview(miniTitle)
        miniTextStack.addArrangedSubview(miniSub)

        miniPlay.setImage(PlayerIcons.play(), for: .normal)
        miniPlay.widthAnchor.constraint(equalToConstant: 38).isActive = true
        miniPlay.heightAnchor.constraint(equalToConstant: 38).isActive = true
        miniPlay.addTarget(self, action: #selector(onTapPlay), for: .touchUpInside)
        miniPlay.enableSpringTap()

        miniSpinner.translatesAutoresizingMaskIntoConstraints = false
        miniSpinner.hidesWhenStopped = true
        miniPlay.addSubview(miniSpinner)
        NSLayoutConstraint.activate([
            miniSpinner.centerXAnchor.constraint(equalTo: miniPlay.centerXAnchor),
            miniSpinner.centerYAnchor.constraint(equalTo: miniPlay.centerYAnchor)
        ])

        miniNext.setImage(PlayerIcons.next(), for: .normal)
        miniNext.widthAnchor.constraint(equalToConstant: 36).isActive = true
        miniNext.heightAnchor.constraint(equalToConstant: 36).isActive = true
        miniNext.addTarget(self, action: #selector(onTapNext), for: .touchUpInside)
        miniNext.enableSpringTap()

        let row = UIStackView(arrangedSubviews: [miniArtWrap, miniTextStack, miniPlay, miniNext])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 12
        row.translatesAutoresizingMaskIntoConstraints = false
        miniBar.addSubview(row)

        NSLayoutConstraint.activate([
            miniBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: ZM.Space.s + 2),
            miniBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -(ZM.Space.s + 2)),
            miniBar.bottomAnchor.constraint(equalTo: tabBar.topAnchor, constant: -(ZM.Space.s + 2)),
            miniBar.heightAnchor.constraint(equalToConstant: 62),

            miniBlur.topAnchor.constraint(equalTo: miniBar.topAnchor),
            miniBlur.bottomAnchor.constraint(equalTo: miniBar.bottomAnchor),
            miniBlur.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor),
            miniBlur.trailingAnchor.constraint(equalTo: miniBar.trailingAnchor),

            miniTopBorder.topAnchor.constraint(equalTo: miniBar.topAnchor),
            miniTopBorder.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor),
            miniTopBorder.trailingAnchor.constraint(equalTo: miniBar.trailingAnchor),
            miniTopBorder.heightAnchor.constraint(equalToConstant: 0.5),

            row.topAnchor.constraint(equalTo: miniBar.topAnchor, constant: 8),
            row.bottomAnchor.constraint(equalTo: miniBar.bottomAnchor, constant: -8),
            row.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: miniBar.trailingAnchor, constant: -10)
        ])
    }

    @objc private func applyTabTheme() {
        let p = theme.palette
        tabBar.barStyle = p.isDark ? .black : .default
        tabBar.isTranslucent = false
        tabBar.barTintColor = p.tabBg
        tabBar.tintColor = p.accent
        tabBar.unselectedItemTintColor = p.subText

        for vc in viewControllers ?? [] {
            if let nav = vc as? UINavigationController {
                nav.navigationBar.barStyle = p.isDark ? .black : .default
                nav.navigationBar.isTranslucent = false
                nav.navigationBar.barTintColor = p.tabBg
                nav.navigationBar.tintColor = p.accent
                nav.navigationBar.titleTextAttributes = [.foregroundColor: p.text]
            }
        }

        miniBlur.effect = UIBlurEffect(style: p.isDark ? .dark : .extraLight)
        miniBar.backgroundColor = p.tabBg.withAlphaComponent(0.72)
        miniSpinner.style = p.isDark ? .white : .gray
        miniTopBorder.backgroundColor = p.border
        miniBar.layer.borderColor = p.border.cgColor
        miniProgressTrack.backgroundColor = p.border.withAlphaComponent(0.55)
        miniProgressFill.backgroundColor = p.accent
        miniArt.backgroundColor = p.surface
        syncMiniPlayer()
    }

    @objc private func syncMiniPlayer() {
        let p = theme.palette
        if let song = svc.currentSong {
            miniTitle.text = song.displayTitle
            miniTitle.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
            miniTitle.textColor = p.text
            miniSub.isHidden = false
            miniSub.text = svc.instrumentalMode ? "♪ Instrumental · \(song.displayArtist)" : song.displayArtist
            miniSub.textColor = svc.instrumentalMode ? p.accent : p.subText
            if svc.isBuffering {
                miniPlay.setImage(nil, for: .normal)
                miniSpinner.startAnimating()
            } else {
                miniSpinner.stopAnimating()
                miniPlay.setImage(svc.isPlaying ? PlayerIcons.pause() : PlayerIcons.play(), for: .normal)
            }
            miniPlay.tintColor = p.text
            miniNext.tintColor = p.text
            miniArt.image = svc.currentArtwork
            miniArt.contentMode = .scaleAspectFill
        } else {
            // Exact Apple Music iOS 12 idle Mini-Player ("Not Playing")
            miniSpinner.stopAnimating()
            miniTitle.text = "Chưa phát"
            miniTitle.font = UIFont.systemFont(ofSize: 15.5, weight: .regular)
            miniTitle.textColor = p.subText
            miniSub.isHidden = true
            miniSub.text = nil
            miniPlay.setImage(PlayerIcons.play(), for: .normal)
            miniPlay.tintColor = p.text
            miniNext.tintColor = p.subText.withAlphaComponent(0.55)
            miniArt.image = TabIcons.songNote()
            miniArt.contentMode = .center
            miniArt.tintColor = p.accent
        }
        updateMiniProgress()
    }

    @objc private func updateMiniProgress() {
        let w = miniBar.bounds.width
        let h = miniBar.bounds.height
        guard w > 1, h > 1 else { return }
        let thickness: CGFloat = 2
        miniProgressTrack.frame = CGRect(x: 0, y: h - thickness, width: w, height: thickness)
        var frac: CGFloat = 0
        if svc.currentSong != nil, svc.duration > 0 {
            frac = CGFloat(min(1.0, max(0.0, svc.currentTime / svc.duration)))
        }
        miniProgressFill.frame = CGRect(x: 0, y: h - thickness, width: w * frac, height: thickness)
        miniProgressTrack.isHidden = (svc.currentSong == nil)
        miniProgressFill.isHidden = (svc.currentSong == nil)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        miniBar.layer.shadowPath = UIBezierPath(roundedRect: miniBar.bounds, cornerRadius: ZM.Radius.l).cgPath
        updateMiniProgress()
    }

    @objc private func syncMiniArtwork() {
        if svc.currentSong != nil {
            miniArt.image = svc.currentArtwork
            miniArt.contentMode = .scaleAspectFill
        }
    }

    @objc private func onTapMiniBar() { presentNowPlaying() }
    @objc private func onTapPlay() {
        miniPlay.zmPopBounce(scale: 1.18)
        svc.togglePlayPause()
    }
    @objc private func onTapNext() {
        miniNext.zmPopBounce(scale: 1.14)
        svc.playNext()
    }

    @objc private func onSwipeMiniNext() {
        if svc.currentSong != nil {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            nudgeMiniTitle(dx: -18)
        }
        svc.playNext()
    }

    @objc private func onSwipeMiniPrev() {
        guard svc.currentSong != nil else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        nudgeMiniTitle(dx: 18)
        svc.playPrevious()
    }

    private func nudgeMiniTitle(dx: CGFloat) {
        UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.miniTextStack.transform = CGAffineTransform(translationX: dx, y: 0)
            self.miniArtWrap.transform = CGAffineTransform(translationX: dx * 0.32, y: 0).scaledBy(x: 0.96, y: 0.96)
            self.miniTextStack.alpha = 0.50
        }, completion: { _ in
            UIView.animate(withDuration: 0.28, delay: 0, usingSpringWithDamping: 0.74, initialSpringVelocity: 0.5, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
                self.miniTextStack.transform = .identity
                self.miniArtWrap.transform = .identity
                self.miniTextStack.alpha = 1.0
            }, completion: nil)
        })
    }

    func applyBackdropProgress(_ p: CGFloat) {
        let clamped = min(1.0, max(0.0, p))
        let scale = 1.0 - 0.06 * clamped
        view.transform = clamped > 0.001 ? CGAffineTransform(scaleX: scale, y: scale) : .identity
        view.layer.cornerRadius = 10 * clamped
        view.clipsToBounds = clamped > 0.001
        if clamped > 0.001 {
            view.bringSubviewToFront(modalDimView)
        }
        modalDimView.alpha = clamped
    }

    private func miniArtFrameInWindow() -> CGRect {
        guard let win = view.window else { return .zero }
        return miniArtWrap.convert(miniArtWrap.bounds, to: win)
    }

    func tabBarController(_ tabBarController: UITabBarController, shouldSelect viewController: UIViewController) -> Bool {
        guard let fromView = selectedViewController?.view,
              let toView = viewController.view,
              fromView !== toView else { return true }
        // Safe, non-destructive Apple-style fade + soft frosted blur veil between browse tabs
        view.viewWithTag(9091)?.removeFromSuperview()
        let blur = UIVisualEffectView(effect: UIBlurEffect(style: theme.palette.isDark ? .dark : .extraLight))
        blur.tag = 9091
        blur.frame = fromView.frame
        blur.alpha = 0.36
        blur.isUserInteractionEnabled = false
        view.insertSubview(blur, belowSubview: miniBar)
        toView.alpha = 0.0
        UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction], animations: {
            toView.alpha = 1.0
            blur.alpha = 0.0
        }, completion: { _ in
            toView.alpha = 1.0
            blur.removeFromSuperview()
        })
        return true
    }

    func presentNowPlaying() {
        if presentedViewController is NowPlayingViewController { return }
        if view.transform == .identity {
            restingMiniArtFrame = miniArtFrameInWindow()
        }
        let np = NowPlayingViewController()
        np.modalPresentationStyle = .overFullScreen
        np.modalPresentationCapturesStatusBarAppearance = true
        np.transitioningDelegate = self
        np.onDismissPanProgress = { [weak self] openFrac in
            self?.applyBackdropProgress(openFrac)
        }
        present(np, animated: true)
    }

    func animationController(forPresented presented: UIViewController, presenting: UIViewController, source: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        guard presented is NowPlayingViewController else { return nil }
        let srcFrame = restingMiniArtFrame.width > 10 ? restingMiniArtFrame : miniArtFrameInWindow()
        return NowPlayingSlideAnimator(presenting: true, tabs: self, sourceArtFrame: srcFrame, artworkImage: svc.currentArtwork)
    }

    func animationController(forDismissed dismissed: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        guard dismissed is NowPlayingViewController else { return nil }
        let srcFrame = restingMiniArtFrame.width > 10 ? restingMiniArtFrame : miniArtFrameInWindow()
        return NowPlayingSlideAnimator(presenting: false, tabs: self, sourceArtFrame: srcFrame, artworkImage: svc.currentArtwork)
    }

    func presentSettings() {
        let p = theme.palette
        let nav = UINavigationController(rootViewController: SettingsViewController())
        nav.navigationBar.barStyle = p.isDark ? .black : .default
        nav.navigationBar.isTranslucent = false
        nav.navigationBar.barTintColor = p.tabBg
        nav.navigationBar.tintColor = p.accent
        nav.navigationBar.titleTextAttributes = [.foregroundColor: p.text]
        present(nav, animated: true)
    }
}
