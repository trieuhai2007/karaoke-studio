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
        let tabs = MainTabBarController()
        mainTabs = tabs
        win.rootViewController = tabs
        win.makeKeyAndVisible()
        self.window = win

        MusicPlayerService.shared.refreshCatalog()
        return true
    }
}

/// Custom Apple Music iOS 12 spring slide-up / slide-down animator for Now Playing.
private final class NowPlayingSlideAnimator: NSObject, UIViewControllerAnimatedTransitioning {
    private let presenting: Bool
    init(presenting: Bool) { self.presenting = presenting }

    func transitionDuration(using transitionContext: UIViewControllerContextTransitioning?) -> TimeInterval {
        return presenting ? 0.42 : 0.30
    }

    func animateTransition(using transitionContext: UIViewControllerContextTransitioning) {
        let container = transitionContext.containerView
        if presenting, let toView = transitionContext.view(forKey: .to) {
            let finalFrame = transitionContext.finalFrame(for: transitionContext.viewController(forKey: .to)!)
            toView.frame = finalFrame.offsetBy(dx: 0, dy: finalFrame.height)
            toView.layer.cornerRadius = 12
            toView.clipsToBounds = true
            container.addSubview(toView)

            UIView.animate(
                withDuration: transitionDuration(using: transitionContext),
                delay: 0,
                usingSpringWithDamping: 0.88,
                initialSpringVelocity: 0.35,
                options: [.curveEaseOut],
                animations: {
                    toView.frame = finalFrame
                    toView.layer.cornerRadius = 0
                },
                completion: { finished in
                    transitionContext.completeTransition(finished)
                }
            )
        } else if !presenting, let fromView = transitionContext.view(forKey: .from) {
            let startFrame = fromView.frame
            UIView.animate(
                withDuration: transitionDuration(using: transitionContext),
                delay: 0,
                options: [.curveEaseIn],
                animations: {
                    fromView.frame = startFrame.offsetBy(dx: 0, dy: startFrame.height)
                    fromView.layer.cornerRadius = 12
                },
                completion: { finished in
                    transitionContext.completeTransition(finished)
                }
            )
        } else {
            transitionContext.completeTransition(true)
        }
    }
}

final class MainTabBarController: UITabBarController, UIViewControllerTransitioningDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let miniBar = UIView()
    private let miniBlur = UIVisualEffectView(effect: UIBlurEffect(style: .extraLight))
    private let miniTopBorder = UIView()
    private let miniArtWrap = UIView()
    private let miniArt = UIImageView()
    private let miniTitle = UILabel()
    private let miniPlay = UIButton(type: .system)
    private let miniSpinner = UIActivityIndicatorView(style: .gray)
    private let miniNext = UIButton(type: .system)

    deinit { NotificationCenter.default.removeObserver(self) }

    override func viewDidLoad() {
        super.viewDidLoad()

        // Apple Music iOS 12 3-tab order: Thư viện | Khám phá | Tìm kiếm
        let libVC = LibraryViewController()
        libVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        libVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        let libNav = UINavigationController(rootViewController: libVC)
        libNav.tabBarItem = UITabBarItem(title: "Thư viện", image: TabIcons.library(), tag: 0)
        libNav.setNavigationBarHidden(true, animated: false)

        let homeVC = HomeViewController()
        homeVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        homeVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        let homeNav = UINavigationController(rootViewController: homeVC)
        homeNav.tabBarItem = UITabBarItem(title: "Khám phá", image: TabIcons.home(), tag: 1)
        homeNav.setNavigationBarHidden(true, animated: false)
        homeVC.onOpenAlbum = { [weak self, weak homeNav] name, songs in
            let rep = songs.first
            let vc = MediaDetailViewController(kind: .album, title: name, subtitle: rep?.displayArtist ?? "", representativeId: rep?.video_id, songs: songs)
            vc.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
            homeNav?.setNavigationBarHidden(false, animated: true)
            homeNav?.pushViewController(vc, animated: true)
        }

        let searchVC = SearchViewController()
        searchVC.asTabRoot = true
        searchVC.onSelectSong = { [weak self] in self?.presentNowPlaying() }
        let searchNav = UINavigationController(rootViewController: searchVC)
        searchNav.tabBarItem = UITabBarItem(title: "Tìm kiếm", image: TabIcons.search(), tag: 2)
        searchNav.setNavigationBarHidden(true, animated: false)

        viewControllers = [libNav, homeNav, searchNav]
        setupMiniPlayer()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmBufferingChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniArtwork), name: .zmArtworkUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTabTheme), name: .zmThemeChanged, object: nil)

        applyTabTheme()
        syncMiniPlayer()
    }

    private func setupMiniPlayer() {
        // Exact Apple Music iOS 12 62pt frosted-glass Mini-Player bar flush above Tab Bar
        miniBar.translatesAutoresizingMaskIntoConstraints = false
        miniBar.backgroundColor = .clear
        miniBar.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onTapMiniBar)))
        view.addSubview(miniBar)

        miniBlur.translatesAutoresizingMaskIntoConstraints = false
        miniBar.addSubview(miniBlur)

        miniTopBorder.translatesAutoresizingMaskIntoConstraints = false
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

        miniTitle.font = UIFont.systemFont(ofSize: 15.5, weight: .regular)
        miniTitle.numberOfLines = 1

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

        let row = UIStackView(arrangedSubviews: [miniArtWrap, miniTitle, miniPlay, miniNext])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 12
        row.translatesAutoresizingMaskIntoConstraints = false
        miniBar.addSubview(row)

        NSLayoutConstraint.activate([
            miniBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            miniBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            miniBar.bottomAnchor.constraint(equalTo: tabBar.topAnchor),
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
            row.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor, constant: 18),
            row.trailingAnchor.constraint(equalTo: miniBar.trailingAnchor, constant: -14)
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
        miniArt.backgroundColor = p.surface
        syncMiniPlayer()
    }

    @objc private func syncMiniPlayer() {
        let p = theme.palette
        if let song = svc.currentSong {
            miniTitle.text = song.displayTitle
            miniTitle.textColor = p.text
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
            miniTitle.textColor = p.subText
            miniPlay.setImage(PlayerIcons.play(), for: .normal)
            miniPlay.tintColor = p.text
            miniNext.tintColor = p.subText.withAlphaComponent(0.55)
            miniArt.image = TabIcons.songNote()
            miniArt.contentMode = .center
            miniArt.tintColor = p.accent
        }
    }

    @objc private func syncMiniArtwork() {
        if svc.currentSong != nil {
            miniArt.image = svc.currentArtwork
            miniArt.contentMode = .scaleAspectFill
        }
    }

    @objc private func onTapMiniBar() { presentNowPlaying() }
    @objc private func onTapPlay() { svc.togglePlayPause() }
    @objc private func onTapNext() { svc.playNext() }

    func presentNowPlaying() {
        if presentedViewController is NowPlayingViewController { return }
        let np = NowPlayingViewController()
        np.modalPresentationStyle = .fullScreen
        np.transitioningDelegate = self
        present(np, animated: true)
    }

    func animationController(forPresented presented: UIViewController, presenting: UIViewController, source: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        return presented is NowPlayingViewController ? NowPlayingSlideAnimator(presenting: true) : nil
    }

    func animationController(forDismissed dismissed: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        return dismissed is NowPlayingViewController ? NowPlayingSlideAnimator(presenting: false) : nil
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
