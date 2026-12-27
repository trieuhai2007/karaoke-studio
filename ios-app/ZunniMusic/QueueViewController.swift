import UIKit

final class QueueViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let cache = CacheManager.shared

    // BitChord 4-pill mode bar: Shuffle | Repeat | ∞ Autoplay | Crossfade
    private let shufflePill = UIButton(type: .system)
    private let repeatPill = UIButton(type: .system)
    private let autoplayPill = UIButton(type: .system)
    private let crossfadePill = UIButton(type: .system)
    private let tableView = UITableView(frame: .zero, style: .plain)
    private var autoplayPreview: [SongSummary] = []

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        styleModePill(shufflePill, image: PlayerIcons.shuffle(), action: #selector(onToggleShuffle))
        styleModePill(repeatPill, image: PlayerIcons.repeatIcon(), action: #selector(onCycleRepeat))
        styleModePill(autoplayPill, image: TabIcons.infinity(), action: #selector(onToggleAutoplay))
        styleModePill(crossfadePill, image: TabIcons.crossfade(), action: #selector(onToggleCrossfade))

        let pillRow = UIStackView(arrangedSubviews: [shufflePill, repeatPill, autoplayPill, crossfadePill])
        pillRow.axis = .horizontal
        pillRow.spacing = 8
        pillRow.distribution = .fillEqually
        pillRow.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(pillRow)

        tableView.backgroundColor = .clear
        tableView.separatorStyle = .none
        tableView.rowHeight = 56
        tableView.dataSource = self
        tableView.delegate = self
        tableView.register(ArtworkSongCell.self, forCellReuseIdentifier: ArtworkSongCell.reuseId)
        tableView.tableFooterView = UIView()
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        NSLayoutConstraint.activate([
            pillRow.topAnchor.constraint(equalTo: view.topAnchor, constant: 6),
            pillRow.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            pillRow.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20),
            pillRow.heightAnchor.constraint(equalToConstant: 32),

            tableView.topAnchor.constraint(equalTo: pillRow.bottomAnchor, constant: 10),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmQueueChanged, object: nil)
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(onPlaybackState), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(reloadAll), name: .zmLibraryUpdated, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)

        applyTheme()
        reloadAll()
    }

    private func styleModePill(_ btn: UIButton, image: UIImage, action: Selector) {
        btn.setImage(image, for: .normal)
        btn.layer.cornerRadius = 16
        btn.layer.borderWidth = 0.5
        btn.addTarget(self, action: action, for: .touchUpInside)
        btn.enableSpringTap()
    }

    @objc private func applyTheme() {
        view.backgroundColor = .clear
        syncPills()
        tableView.reloadData()
    }

    private var activePalette: ThemePalette {
        return theme.nowPlayingPalette
    }

    private func syncPills() {
        let p = activePalette
        let activeBg = UIColor(white: 1.0, alpha: 0.28)
        let activeBorder = UIColor(white: 1.0, alpha: 0.55)
        let idleBg = UIColor(white: 1.0, alpha: 0.10)
        let idleBorder = UIColor(white: 1.0, alpha: 0.16)

        func apply(_ b: UIButton, on: Bool) {
            b.backgroundColor = on ? activeBg : idleBg
            b.layer.borderColor = (on ? activeBorder : idleBorder).cgColor
            b.tintColor = on ? .white : p.text.withAlphaComponent(0.62)
        }

        apply(shufflePill, on: svc.shuffleEnabled)
        apply(repeatPill, on: svc.repeatMode != .off)
        apply(autoplayPill, on: svc.autoplayEnabled)
        apply(crossfadePill, on: svc.shouldUseCrossfadeNow)
        crossfadePill.alpha = svc.isCrossfadeSuppressedForAlbum ? 0.45 : 1.0
    }

    @objc private func onPlaybackState() {
        syncPills()
    }

    @objc private func reloadAll() {
        let queuedIds = Set(svc.queue.map { $0.video_id })
        let seed: SongSummary? = svc.currentSong.map { cur in
            svc.searchById[cur.video_id]?.song ?? SongSummary(
                video_id: cur.video_id,
                title: cur.title,
                artist: cur.artist,
                album: cur.album,
                duration: cur.duration,
                category: cur.category,
                updated_at: nil
            )
        }
        let moodForNext: MoodPreset = svc.activeStationName != nil ? svc.currentMood : .auto
        autoplayPreview = svc.recommendedSongs(limit: 18, forMood: moodForNext, useGlobalTaste: seed == nil, seedSong: seed)
            .filter { !queuedIds.contains($0.video_id) }
        syncPills()
        tableView.reloadData()
    }

    @objc private func onToggleShuffle() {
        svc.shuffleEnabled.toggle()
        syncPills()
    }

    @objc private func onCycleRepeat() {
        let nextRaw = (svc.repeatMode.rawValue + 1) % 3
        svc.repeatMode = RepeatMode(rawValue: nextRaw) ?? .all
        syncPills()
    }

    @objc private func onToggleAutoplay() {
        svc.autoplayEnabled.toggle()
        syncPills()
        tableView.reloadData()
    }

    @objc private func onToggleCrossfade() {
        svc.crossfadeSeconds = svc.crossfadeSeconds > 0 ? 0 : 3
        syncPills()
    }

    @objc private func onClearQueue() {
        svc.clearQueue()
        tableView.setEditing(false, animated: true)
    }

    @objc private func onToggleReorder() {
        tableView.setEditing(!tableView.isEditing, animated: true)
        tableView.reloadSections(IndexSet(integer: 0), with: .none)
    }

    func numberOfSections(in tableView: UITableView) -> Int {
        return svc.autoplayEnabled ? 2 : 1
    }

    func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        if section == 0 && svc.queue.isEmpty { return 0 }
        return 34
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        if section == 0 && svc.queue.isEmpty { return nil }
        let p = activePalette
        let container = UIView()
        container.backgroundColor = .clear

        let titleLbl = UILabel()
        titleLbl.translatesAutoresizingMaskIntoConstraints = false
        titleLbl.textColor = p.text
        titleLbl.font = UIFont.systemFont(ofSize: 14, weight: .bold)
        titleLbl.text = section == 0 ? "Hàng chờ (\(svc.queue.count))" : "Tiếp tục phát"
        container.addSubview(titleLbl)

        NSLayoutConstraint.activate([
            titleLbl.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 20),
            titleLbl.centerYAnchor.constraint(equalTo: container.centerYAnchor)
        ])

        if section == 0 {
            let clearBtn = UIButton(type: .system)
            clearBtn.translatesAutoresizingMaskIntoConstraints = false
            clearBtn.setTitle("Xóa", for: .normal)
            clearBtn.setTitleColor(p.subText, for: .normal)
            clearBtn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
            clearBtn.addTarget(self, action: #selector(onClearQueue), for: .touchUpInside)

            let editBtn = UIButton(type: .system)
            editBtn.translatesAutoresizingMaskIntoConstraints = false
            editBtn.setTitle(tableView.isEditing ? "Xong" : "Sắp xếp", for: .normal)
            editBtn.setTitleColor(p.accent, for: .normal)
            editBtn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
            editBtn.addTarget(self, action: #selector(onToggleReorder), for: .touchUpInside)

            let actions = UIStackView(arrangedSubviews: [editBtn, clearBtn])
            actions.translatesAutoresizingMaskIntoConstraints = false
            actions.axis = .horizontal
            actions.spacing = 12
            container.addSubview(actions)
            NSLayoutConstraint.activate([
                actions.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -20),
                actions.centerYAnchor.constraint(equalTo: container.centerYAnchor)
            ])
        }
        return container
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return section == 0 ? svc.queue.count : autoplayPreview.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard let cell = tableView.dequeueReusableCell(withIdentifier: ArtworkSongCell.reuseId, for: indexPath) as? ArtworkSongCell else {
            return UITableViewCell()
        }
        let s = indexPath.section == 0 ? svc.queue[indexPath.row] : autoplayPreview[indexPath.row]
        cell.configure(
            song: s,
            palette: activePalette,
            isCurrent: false,
            isCached: cache.isCached(videoId: s.video_id),
            showArtwork: true,
            showAlbum: false
        )
        if indexPath.section == 1 {
            cell.moreBtn.setImage(TabIcons.plus(), for: .normal)
            cell.onTapMore = { [weak self] in
                self?.svc.addToQueue(s)
            }
        } else {
            cell.moreBtn.setImage(TabIcons.more(), for: .normal)
            cell.onTapMore = { [weak self] in
                guard let self = self else { return }
                let sheet = UIAlertController(title: s.displayTitle, message: nil, preferredStyle: .actionSheet)
                sheet.addAction(UIAlertAction(title: "Bỏ khỏi hàng chờ", style: .destructive) { _ in
                    self.svc.removeFromQueue(at: indexPath.row)
                })
                sheet.addAction(UIAlertAction(title: "Hủy", style: .cancel))
                self.present(sheet, animated: true)
            }
        }
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.section == 0 {
            svc.playQueueItem(at: indexPath.row)
        } else {
            svc.loadAndPlay(videoId: autoplayPreview[indexPath.row].video_id)
        }
    }

    func tableView(_ tableView: UITableView, canMoveRowAt indexPath: IndexPath) -> Bool {
        return indexPath.section == 0 && svc.queue.count > 1
    }

    func tableView(_ tableView: UITableView, targetIndexPathForMoveFromRowAt sourceIndexPath: IndexPath, toProposedIndexPath proposedDestinationIndexPath: IndexPath) -> IndexPath {
        if proposedDestinationIndexPath.section != 0 {
            return IndexPath(row: max(0, svc.queue.count - 1), section: 0)
        }
        return proposedDestinationIndexPath
    }

    func tableView(_ tableView: UITableView, moveRowAt sourceIndexPath: IndexPath, to destinationIndexPath: IndexPath) {
        if sourceIndexPath.section == 0 && destinationIndexPath.section == 0 {
            svc.moveQueueItem(from: sourceIndexPath.row, to: destinationIndexPath.row)
        }
    }

    func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        let s = indexPath.section == 0 ? svc.queue[indexPath.row] : autoplayPreview[indexPath.row]
        let title = indexPath.section == 0 ? "Phát tiếp" : "Thêm chờ"
        let act = UIContextualAction(style: .normal, title: title) { [weak self] _, _, done in
            self?.svc.addToQueue(s, playNext: indexPath.section == 0)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            done(true)
        }
        act.backgroundColor = activePalette.accent
        let cfg = UISwipeActionsConfiguration(actions: [act])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }

    func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        let isQueue = (indexPath.section == 0)
        let title = isQueue ? "Xóa" : "Ẩn"
        let act = UIContextualAction(style: .destructive, title: title) { [weak self] _, _, done in
            guard let self = self else { done(false); return }
            if isQueue {
                self.svc.removeFromQueue(at: indexPath.row)
            } else {
                let s = self.autoplayPreview[indexPath.row]
                self.svc.toggleDislike(s.video_id)
                self.reloadAll()
            }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            done(true)
        }
        let cfg = UISwipeActionsConfiguration(actions: [act])
        cfg.performsFirstActionWithFullSwipe = true
        return cfg
    }
}
