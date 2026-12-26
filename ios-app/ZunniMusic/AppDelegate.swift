import UIKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private var tabBarController: UITabBarController?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let win = UIWindow(frame: UIScreen.main.bounds)
        let tabs = UITabBarController()

        let npVC = NowPlayingViewController()
        npVC.tabBarItem = UITabBarItem(title: "Đang phát", image: TabIcons.nowPlaying(), tag: 0)

        let lyrVC = LyricsViewController()
        lyrVC.tabBarItem = UITabBarItem(title: "Lời hát", image: TabIcons.lyrics(), tag: 1)

        let libVC = LibraryViewController()
        libVC.tabBarItem = UITabBarItem(title: "Thư viện", image: TabIcons.library(), tag: 2)

        let setVC = SettingsViewController()
        setVC.tabBarItem = UITabBarItem(title: "Cài đặt", image: TabIcons.settings(), tag: 3)

        tabs.viewControllers = [npVC, lyrVC, libVC, setVC]
        tabBarController = tabs
        applyTabTheme()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applyTabTheme),
            name: .zmThemeChanged,
            object: nil
        )

        win.rootViewController = tabs
        win.makeKeyAndVisible()
        self.window = win

        MusicPlayerService.shared.refreshCatalog()
        return true
    }

    @objc private func applyTabTheme() {
        guard let tabs = tabBarController else { return }
        let p = ThemeManager.shared.palette
        tabs.tabBar.barStyle = p.isDark ? .black : .default
        tabs.tabBar.isTranslucent = false
        tabs.tabBar.barTintColor = p.tabBg
        tabs.tabBar.tintColor = p.accent
        tabs.tabBar.unselectedItemTintColor = p.subText
    }
}
