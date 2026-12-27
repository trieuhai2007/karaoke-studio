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

final class MainTabBarController: UITabBarController {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let miniBar = UIView()
    private let miniArt = UIImageView()
    private let miniTitle = UILabel()
    private let miniSub = UILabel()
    private let miniPlay = UIButton(type: .system)
    private let miniNext = UIButton(type: .system)
    private let miniProgress = UIView()
    private var miniProgressWidth: NSLayoutConstraint?

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        let homeVC = HomeViewController()
        homeVC.tabBarItem = UITabBarItem(title: "Khám phá", image: TabIcons.home(), tag: 0)
        homeVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        homeVC.onOpenSearch = { [weak self] in self?.presentSearch() }
        homeVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        homeVC.onOpenAlbum = { [weak self] name, songs in
            self?.presentSongList(title: name, songs: songs, playlistId: nil)
        }

        let libVC = LibraryViewController()
        libVC.tabBarItem = UITabBarItem(title: "Thư viện", image: TabIcons.library(), tag: 1)
        libVC.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        libVC.onOpenSearch = { [weak self] in self?.presentSearch() }
        libVC.onOpenSettings = { [weak self] in self?.presentSettings() }
        libVC.onOpenSongList = { [weak self] name, songs, pid in
            self?.presentSongList(title: name, songs: songs, playlistId: pid)
        }

        viewControllers = [homeVC, libVC]
        setupMiniPlayer()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniPlayer), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniArtwork), name: .zmArtworkUpdated, object: nil)
        nc.addObserver(self, selector: #selector(syncMiniProgress), name: .zmProgressUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTabTheme), name: .zmThemeChanged, object: nil)

        applyTabTheme()
        syncMiniPlayer()
    }

    private func setupMiniPlayer() {
        miniBar.translatesAutoresizingMaskIntoConstraints = false
        miniBar.layer.cornerRadius = 14
        miniBar.layer.borderWidth = 1
        miniBar.clipsToBounds = true
        miniBar.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(onTapMiniBar)))
        view.addSubview(miniBar)

        miniProgress.translatesAutoresizingMaskIntoConstraints = false
        miniBar.addSubview(miniProgress)
        let pw = miniProgress.widthAnchor.constraint(equalToConstant: 0)
        miniProgressWidth = pw

        miniArt.translatesAutoresizingMaskIntoConstraints = false
        miniArt.layer.cornerRadius = 7
        miniArt.clipsToBounds = true
        miniArt.contentMode = .scaleAspectFill

        miniTitle.font = UIFont.systemFont(ofSize: 13.5, weight: .semibold)
        miniTitle.numberOfLines = 1
        miniSub.font = UIFont.systemFont(ofSize: 11.5)
        miniSub.numberOfLines = 1

        let meta = UIStackView(arrangedSubviews: [miniTitle, miniSub])
        meta.axis = .vertical
        meta.spacing = 1

        miniPlay.setImage(PlayerIcons.play(), for: .normal)
        miniPlay.widthAnchor.constraint(equalToConstant: 36).isActive = true
        miniPlay.heightAnchor.constraint(equalToConstant: 36).isActive = true
        miniPlay.addTarget(self, action: #selector(onTapPlay), for: .touchUpInside)

        miniNext.setImage(PlayerIcons.next(), for: .normal)
        miniNext.widthAnchor.constraint(equalToConstant: 34).isActive = true
        miniNext.heightAnchor.constraint(equalToConstant: 34).isActive = true
        miniNext.addTarget(self, action: #selector(onTapNext), for: .touchUpInside)

        let row = UIStackView(arrangedSubviews: [miniArt, meta, miniPlay, miniNext])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        miniBar.addSubview(row)

        NSLayoutConstraint.activate([
            miniBar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            miniBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
            miniBar.bottomAnchor.constraint(equalTo: tabBar.topAnchor, constant: -8),
            miniBar.heightAnchor.constraint(equalToConstant: 56),

            miniProgress.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor),
            miniProgress.bottomAnchor.constraint(equalTo: miniBar.bottomAnchor),
            miniProgress.heightAnchor.constraint(equalToConstant: 2),
            pw,

            miniArt.widthAnchor.constraint(equalToConstant: 40),
            miniArt.heightAnchor.constraint(equalToConstant: 40),

            row.topAnchor.constraint(equalTo: miniBar.topAnchor, constant: 6),
            row.bottomAnchor.constraint(equalTo: miniBar.bottomAnchor, constant: -6),
            row.leadingAnchor.constraint(equalTo: miniBar.leadingAnchor, constant: 8),
            row.trailingAnchor.constraint(equalTo: miniBar.trailingAnchor, constant: -6)
        ])
    }

    @objc private func applyTabTheme() {
        let p = theme.palette
        tabBar.barStyle = p.isDark ? .black : .default
        tabBar.isTranslucent = false
        tabBar.barTintColor = p.tabBg
        tabBar.tintColor = p.accent
        tabBar.unselectedItemTintColor = p.subText

        miniBar.backgroundColor = p.isDark ? UIColor(red: 0.12, green: 0.12, blue: 0.16, alpha: 0.96) : UIColor(white: 1.0, alpha: 0.96)
        miniBar.layer.borderColor = p.border.cgColor
        miniArt.backgroundColor = p.isDark ? UIColor(white: 0.18, alpha: 1.0) : UIColor(white: 0.88, alpha: 1.0)
        miniTitle.textColor = p.text
        miniSub.textColor = p.subText
        miniPlay.tintColor = p.text
        miniNext.tintColor = p.text
        miniProgress.backgroundColor = p.accent
    }

    @objc private func syncMiniPlayer() {
        guard let song = svc.currentSong else {
            miniBar.isHidden = true
            return
        }
        miniBar.isHidden = false
        miniTitle.text = song.displayTitle
        miniSub.text = svc.currentArtistAlbumText()
        miniPlay.setImage(svc.isPlaying ? PlayerIcons.pause() : PlayerIcons.play(), for: .normal)
        miniArt.image = svc.currentArtwork
        syncMiniProgress()
    }

    @objc private func syncMiniArtwork() {
        miniArt.image = svc.currentArtwork
    }

    @objc private func syncMiniProgress() {
        let frac: CGFloat = svc.duration > 0 ? CGFloat(min(1.0, max(0.0, svc.currentTime / svc.duration))) : 0
        miniProgressWidth?.constant = miniBar.bounds.width * frac
    }

    @objc private func onTapMiniBar() { presentNowPlaying() }
    @objc private func onTapPlay() { svc.togglePlayPause() }
    @objc private func onTapNext() { svc.playNext() }

    func presentNowPlaying() {
        if presentedViewController is NowPlayingViewController { return }
        let np = NowPlayingViewController()
        np.modalPresentationStyle = .fullScreen
        present(np, animated: true)
    }

    func presentSearch() {
        let s = SearchViewController()
        s.onSelectSong = { [weak self] in self?.presentNowPlaying() }
        let nav = UINavigationController(rootViewController: s)
        present(nav, animated: true)
    }

    func presentSettings() {
        let nav = UINavigationController(rootViewController: SettingsViewController())
        present(nav, animated: true)
    }

    func presentSongList(title: String, songs: [SongSummary], playlistId: String?) {
        let vc = SongListViewController(title: title, songs: songs, playlistId: playlistId)
        vc.navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Đóng", style: .plain, target: vc, action: #selector(UIViewController.zmDismissModal))
        vc.onOpenNowPlaying = { [weak self] in self?.presentNowPlaying() }
        let nav = UINavigationController(rootViewController: vc)
        nav.navigationBar.barStyle = theme.palette.isDark ? .black : .default
        nav.navigationBar.tintColor = theme.palette.accent
        present(nav, animated: true)
    }
}

private extension UIViewController {
    @objc func zmDismissModal() {
        dismiss(animated: true)
    }
}
