import UIKit

final class QueueViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let headerTitle = UILabel()
    private let clearBtn = UIButton(type: .system)
    private let autoplayBtn = UIButton(type: .system)
    private var autoplayPreview: [SongSummary] = []
    var embeddedMode = false

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        headerTitle.text = "Hàng chờ"
        headerTitle.font = UIFont.systemFont(ofSize: 16, weight: .bold)

        clearBtn.setTitle("Xóa", for: .normal)
        clearBtn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
        clearBtn.addTarget(self, action: #selector(onClear), for: .touchUpInside)

        autoplayBtn.titleLabel?.font = UIFont.systemFont(ofSize: 12, weight: .bold)
        autoplayBtn.layer.cornerRadius = 12
        autoplayBtn.layer.borderWidth = 1
        autoplayBtn.contentEdgeInsets = UIEdgeInsets(top: 4, left: 10, bottom: 4, right: 10)
        autoplayBtn.addTarget(self, action: #selector(onToggleAutoplay), for: .touchUpInside)

        let head = UIStackView(arrangedSubviews: [headerTitle, UIView(), clearBtn, autoplayBtn])
        head.axis = .horizontal
        head.spacing = 8
        head.alignment = .center
        head.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(head)

        tableView.backgroundColor = .clear
        tableView.dataSource = self
        tableView.delegate = self
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            head.topAnchor.constraint(equalTo: embeddedMode ? view.topAnchor : guide.topAnchor, constant: 10),
            head.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            head.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            tableView.topAnchor.constraint(equalTo: head.bottomAnchor, constant: 8),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: embeddedMode ? view.bottomAnchor : guide.bottomAnchor)
        ])

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmQueueChanged, object: nil)
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
        reloadAll()
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = embeddedMode ? .clear : p.bg
        headerTitle.textColor = p.text
        clearBtn.setTitleColor(p.subText, for: .normal)
        tableView.separatorColor = p.border
        syncButtons()
        tableView.reloadData()
    }

    private func syncButtons() {
        let p = theme.palette
        clearBtn.isHidden = svc.queue.isEmpty
        autoplayBtn.setTitle(svc.autoplayEnabled ? "∞ Autoplay: BẬT" : "∞ Autoplay: TẮT", for: .normal)
        autoplayBtn.backgroundColor = svc.autoplayEnabled ? p.accent : p.chipBg
        autoplayBtn.layer.borderColor = (svc.autoplayEnabled ? p.accent : p.border).cgColor
        autoplayBtn.setTitleColor(svc.autoplayEnabled ? .white : p.text, for: .normal)
    }

    @objc private func reloadAll() {
        let queuedIds = Set(svc.queue.map { $0.video_id })
        autoplayPreview = svc.recommendedSongs(limit: 16).filter { !queuedIds.contains($0.video_id) }
        syncButtons()
        tableView.reloadData()
    }

    @objc private func onClear() {
        svc.clearQueue()
    }

    @objc private func onToggleAutoplay() {
        svc.autoplayEnabled.toggle()
        syncButtons()
        tableView.reloadData()
    }

    func numberOfSections(in tableView: UITableView) -> Int {
        return svc.autoplayEnabled ? 2 : 1
    }

    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        if section == 0 {
            return svc.queue.isEmpty ? "Hàng chờ trống" : "Tiếp theo (\(svc.queue.count))"
        }
        return "∞ Tự động phát · \(svc.currentMood.label)"
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if section == 0 { return svc.queue.count }
        return autoplayPreview.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        let cell = tableView.dequeueReusableCell(withIdentifier: "QCell") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "QCell")
        cell.backgroundColor = .clear
        let s = indexPath.section == 0 ? svc.queue[indexPath.row] : autoplayPreview[indexPath.row]
        let cached = cache.isCached(videoId: s.video_id)
        cell.textLabel?.text = (cached ? "● " : "") + s.displayTitle
        cell.textLabel?.textColor = p.text
        cell.textLabel?.font = UIFont.systemFont(ofSize: 14.5, weight: .semibold)
        cell.detailTextLabel?.text = s.artistAlbumSubtitle
        cell.detailTextLabel?.textColor = p.subText
        cell.detailTextLabel?.font = UIFont.systemFont(ofSize: 12)
        if indexPath.section == 1 {
            let add = UIButton(type: .system)
            add.setImage(TabIcons.plus(), for: .normal)
            add.tintColor = p.subText
            add.frame = CGRect(x: 0, y: 0, width: 32, height: 32)
            add.tag = indexPath.row
            add.addTarget(self, action: #selector(onAddAutoplay(_:)), for: .touchUpInside)
            cell.accessoryView = add
        } else {
            cell.accessoryView = nil
        }
        return cell
    }

    @objc private func onAddAutoplay(_ sender: UIButton) {
        guard sender.tag >= 0 && sender.tag < autoplayPreview.count else { return }
        svc.addToQueue(autoplayPreview[sender.tag])
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.section == 0 {
            svc.playQueueItem(at: indexPath.row)
        } else {
            svc.loadAndPlay(videoId: autoplayPreview[indexPath.row].video_id)
        }
    }

    func tableView(_ tableView: UITableView, commit editingStyle: UITableViewCell.EditingStyle, forRowAt indexPath: IndexPath) {
        if indexPath.section == 0 && editingStyle == .delete {
            svc.removeFromQueue(at: indexPath.row)
        }
    }
}
