import UIKit

final class SettingsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let cache = CacheManager.shared
    private let theme = ThemeManager.shared
    private let tableView = UITableView(frame: .zero, style: .grouped)

    private var cacheStats: (files: Int, bytes: Int64) = (0, 0)

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Cài đặt"
        if presentingViewController != nil {
            navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Xong", style: .done, target: self, action: #selector(onClose))
        }
        tableView.dataSource = self
        tableView.delegate = self
        tableView.rowHeight = UITableView.automaticDimension
        tableView.estimatedRowHeight = 56
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            tableView.topAnchor.constraint(equalTo: guide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(reloadTable), name: .zmLibraryUpdated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(reloadTable), name: .zmPlaybackStateChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(reloadTable), name: .zmServerStatusChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onCacheChanged), name: .zmCacheUpdated, object: nil)
        applyTheme()
    }

    @objc private func onCacheChanged() {
        refreshStats()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refreshStats()
    }

    private func refreshStats() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self else { return }
            let st = self.cache.stats()
            DispatchQueue.main.async {
                self.cacheStats = st
                self.tableView.reloadData()
            }
        }
    }

    @objc private func reloadTable() {
        tableView.reloadData()
    }

    @objc private func onClose() {
        dismiss(animated: true)
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        tableView.backgroundColor = p.bg
        tableView.separatorColor = p.border
        navigationController?.navigationBar.barStyle = p.isDark ? .black : .default
        navigationController?.navigationBar.isTranslucent = false
        navigationController?.navigationBar.barTintColor = p.tabBg
        navigationController?.navigationBar.tintColor = p.accent
        navigationController?.navigationBar.titleTextAttributes = [.foregroundColor: p.text]
        setNeedsStatusBarAppearanceUpdate()
        tableView.reloadData()
    }

    // MARK: - Sections
    // 0: Giao diện & Màn khóa
    // 1: Phát nhạc (Crossfade, Autoplay, Sleep Timer)
    // 2: Bộ nhớ đệm (Cache MP3 Offline)
    // 3: Thư viện & Thông tin

    func numberOfSections(in tableView: UITableView) -> Int {
        return 4
    }

    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        switch section {
        case 0: return "GIAO DIỆN & MÀN HÌNH KHÓA"
        case 1: return "PHÁT NHẠC"
        case 2: return "BỘ NHỚ ĐỆM OFFLINE (MP3)"
        default: return "THƯ VIỆN & ỨNG DỤNG"
        }
    }

    func tableView(_ tableView: UITableView, willDisplayHeaderView view: UIView, forSection section: Int) {
        if let hf = view as? UITableViewHeaderFooterView {
            hf.textLabel?.textColor = theme.palette.subText
            hf.contentView.backgroundColor = theme.palette.bg
        }
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        switch section {
        case 0: return 3
        case 1: return 4
        case 2: return 3
        default: return 3
        }
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let isValueRow = (indexPath.section == 1 && (indexPath.row == 0 || indexPath.row == 3))
            || (indexPath.section == 2 && indexPath.row <= 1)
            || (indexPath.section == 3)
        let cell = UITableViewCell(style: isValueRow ? .value1 : .subtitle, reuseIdentifier: nil)
        cell.backgroundColor = p.isDark ? UIColor(red: 0.11, green: 0.11, blue: 0.15, alpha: 1.0) : .white
        cell.textLabel?.textColor = p.text
        cell.detailTextLabel?.textColor = p.subText
        cell.textLabel?.font = UIFont.systemFont(ofSize: 15, weight: .medium)
        cell.detailTextLabel?.font = UIFont.systemFont(ofSize: isValueRow ? 14 : 12)
        cell.detailTextLabel?.numberOfLines = isValueRow ? 1 : 2

        switch indexPath.section {
        case 0:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Giao diện tối (tab duyệt)"
                cell.detailTextLabel?.text = "Mặc định sáng kiểu Apple Music; Now Playing luôn tối"
                let sw = UISwitch()
                sw.isOn = theme.isDarkMode
                sw.onTintColor = p.accent
                sw.addTarget(self, action: #selector(onToggleDark(_:)), for: .valueChanged)
                cell.accessoryView = sw
                cell.selectionStyle = .none
            } else if indexPath.row == 1 {
                cell.textLabel?.text = "Lời trên màn khóa"
                cell.detailTextLabel?.text = "Hiện câu hát đang phát thay tên ca sĩ"
                let sw = UISwitch()
                sw.isOn = svc.lockLyricsEnabled
                sw.onTintColor = p.accent
                sw.addTarget(self, action: #selector(onToggleLockLyrics(_:)), for: .valueChanged)
                cell.accessoryView = sw
                cell.selectionStyle = .none
            } else {
                cell.textLabel?.text = "Phiên âm lời (KR / JP / CN)"
                cell.detailTextLabel?.text = "Tự động hiển thị Romaji / Pinyin dưới lời gốc"
                let sw = UISwitch()
                sw.isOn = svc.romanizationEnabled
                sw.onTintColor = p.accent
                sw.addTarget(self, action: #selector(onToggleRomanization(_:)), for: .valueChanged)
                cell.accessoryView = sw
                cell.selectionStyle = .none
            }
        case 1:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Crossfade"
                cell.detailTextLabel?.text = svc.crossfadeSeconds == 0 ? "Tắt" : "\(svc.crossfadeSeconds)s (tắt khi nghe Album)"
                cell.accessoryType = .disclosureIndicator
            } else if indexPath.row == 1 {
                cell.textLabel?.text = "Phát tự động (Autoplay)"
                cell.detailTextLabel?.text = "Tiếp tục phát bài tương tự khi hết hàng chờ"
                let sw = UISwitch()
                sw.isOn = svc.autoplayEnabled
                sw.onTintColor = p.accent
                sw.addTarget(self, action: #selector(onToggleAutoplay(_:)), for: .valueChanged)
                cell.accessoryView = sw
                cell.selectionStyle = .none
            } else if indexPath.row == 2 {
                cell.textLabel?.text = "Chế độ Instrumental (Beat)"
                cell.detailTextLabel?.text = "Chỉ phát nhạc nền không lời — hợp khi đi ngủ, đi tắm"
                let sw = UISwitch()
                sw.isOn = svc.instrumentalMode
                sw.onTintColor = p.accent
                sw.addTarget(self, action: #selector(onToggleInstrumental(_:)), for: .valueChanged)
                cell.accessoryView = sw
                cell.selectionStyle = .none
            } else {
                cell.textLabel?.text = "Hẹn giờ tắt nhạc"
                cell.detailTextLabel?.text = svc.sleepTimerLabel()
                cell.accessoryType = .disclosureIndicator
            }
        case 2:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Đã lưu trên máy"
                cell.detailTextLabel?.text = "\(cacheStats.files) file · \(CacheManager.formatBytes(cacheStats.bytes))"
                cell.selectionStyle = .none
            } else if indexPath.row == 1 {
                cell.textLabel?.text = "Giới hạn bộ nhớ đệm"
                cell.detailTextLabel?.text = cache.maxCacheMB == 0 ? "Tắt cache" : (cache.maxCacheMB >= 1024 ? "\(cache.maxCacheMB / 1024) GB" : "\(cache.maxCacheMB) MB")
                cell.accessoryType = .disclosureIndicator
            } else {
                cell.textLabel?.text = "Xóa toàn bộ bộ nhớ đệm"
                cell.textLabel?.textColor = p.accent
                cell.detailTextLabel?.text = nil
            }
        default:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Trạng thái server"
                cell.detailTextLabel?.text = svc.serverStatusText
                cell.detailTextLabel?.textColor = svc.serverConnected
                    ? (p.isDark ? UIColor(red: 0.45, green: 0.92, blue: 0.62, alpha: 1.0) : UIColor(red: 0.08, green: 0.56, blue: 0.26, alpha: 1.0))
                    : p.accent
            } else if indexPath.row == 1 {
                cell.textLabel?.text = "Làm mới thư viện nhạc"
                cell.detailTextLabel?.text = "\(svc.availableIds.count) sẵn sàng"
            } else {
                cell.textLabel?.text = "Zunni Music (iOS 12+)"
                cell.detailTextLabel?.text = "v0.5.5.1"
                cell.selectionStyle = .none
            }
        }
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch (indexPath.section, indexPath.row) {
        case (1, 0):
            showCrossfadePicker()
        case (1, 3):
            showSleepTimerPicker()
        case (2, 1):
            showCacheLimitPicker()
        case (2, 2):
            confirmClearCache()
        case (3, 0):
            svc.checkServerHealth { [weak self] ok, ms in
                self?.tableView.reloadData()
                let msg = ok
                    ? "Kết nối ổn định tới Cloud Gateway (\(ms) ms)."
                    : "Không kết nối được server. App vẫn phát được các bài đã cache trên máy."
                self?.showAlert(title: ok ? "Server hoạt động" : "Mất kết nối", message: msg)
            }
            svc.refreshCatalog(checkHealth: false, force: true)
        case (3, 1):
            svc.refreshCatalog(force: true)
            showAlert(title: "Đang làm mới", message: "Đang tải lại danh sách bài hát mới nhất từ Cloud...")
        default:
            break
        }
    }

    @objc private func onToggleDark(_ sender: UISwitch) {
        theme.isDarkMode = sender.isOn
    }

    @objc private func onToggleLockLyrics(_ sender: UISwitch) {
        svc.lockLyricsEnabled = sender.isOn
    }

    @objc private func onToggleRomanization(_ sender: UISwitch) {
        svc.romanizationEnabled = sender.isOn
    }

    @objc private func onToggleAutoplay(_ sender: UISwitch) {
        svc.autoplayEnabled = sender.isOn
    }

    @objc private func onToggleInstrumental(_ sender: UISwitch) {
        svc.instrumentalMode = sender.isOn
    }

    private func showCrossfadePicker() {
        let sheet = UIAlertController(title: "Crossfade chuyển bài", message: nil, preferredStyle: .actionSheet)
        for sec in [0, 2, 3, 5] {
            let label = sec == 0 ? "Tắt" : "\(sec) giây"
            sheet.addAction(UIAlertAction(title: label, style: .default) { [weak self] _ in
                self?.svc.crossfadeSeconds = sec
                self?.tableView.reloadData()
            })
        }
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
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
                self?.tableView.reloadData()
            })
        }
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    private func showCacheLimitPicker() {
        let sheet = UIAlertController(title: "Giới hạn bộ nhớ đệm MP3", message: "Bài đã nghe sẽ tự lưu lại để lần sau phát tức thì không tốn 4G.", preferredStyle: .actionSheet)
        let options: [(String, Int)] = [
            ("Tắt cache (chỉ stream)", 0),
            ("200 MB (~40 bài)", 200),
            ("500 MB (~100 bài)", 500),
            ("1 GB (~210 bài)", 1024),
            ("2 GB (~430 bài)", 2048)
        ]
        for (title, mb) in options {
            sheet.addAction(UIAlertAction(title: title, style: .default) { [weak self] _ in
                self?.cache.maxCacheMB = mb
                self?.refreshStats()
            })
        }
        sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        present(sheet, animated: true)
    }

    private func confirmClearCache() {
        let alert = UIAlertController(
            title: "Xóa bộ nhớ đệm?",
            message: "Sẽ xóa \(cacheStats.files) file nhạc đã cache (\(CacheManager.formatBytes(cacheStats.bytes))) trên máy.",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        alert.addAction(UIAlertAction(title: "Xóa ngay", style: .destructive) { [weak self] _ in
            self?.cache.clearAll {
                self?.refreshStats()
            }
        })
        present(alert, animated: true)
    }

    private func showAlert(title: String, message: String) {
        let a = UIAlertController(title: title, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default))
        present(a, animated: true)
    }
}
