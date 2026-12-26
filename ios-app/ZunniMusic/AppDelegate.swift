import UIKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let win = UIWindow(frame: UIScreen.main.bounds)
        let tabs = UITabBarController()

        let npVC = NowPlayingViewController()
        npVC.tabBarItem = UITabBarItem(title: "Đang phát", image: nil, tag: 0)

        let lyrVC = LyricsViewController()
        lyrVC.tabBarItem = UITabBarItem(title: "Lời hát", image: nil, tag: 1)

        let libVC = LibraryViewController()
        libVC.tabBarItem = UITabBarItem(title: "Thư viện", image: nil, tag: 2)

        tabs.viewControllers = [npVC, lyrVC, libVC]
        tabs.tabBar.barStyle = .black
        tabs.tabBar.isTranslucent = false
        tabs.tabBar.barTintColor = UIColor(red: 0.06, green: 0.06, blue: 0.09, alpha: 1.0)
        tabs.tabBar.tintColor = UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 1.0)
        tabs.tabBar.unselectedItemTintColor = UIColor(white: 1.0, alpha: 0.55)

        let textAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 12, weight: .semibold)
        ]
        UITabBarItem.appearance().setTitleTextAttributes(textAttrs, for: .normal)
        UITabBarItem.appearance().titlePositionAdjustment = UIOffset(horizontal: 0, vertical: -10)

        win.rootViewController = tabs
        win.makeKeyAndVisible()
        self.window = win

        MusicPlayerService.shared.refreshCatalog()
        return true
    }
}
