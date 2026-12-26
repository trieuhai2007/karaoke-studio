import UIKit

private final class LyricRowCell: UITableViewCell {
    let sweepLabel = WordSweepLabel()
    private let bgCard = UIView()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        contentView.backgroundColor = .clear

        bgCard.layer.cornerRadius = 12
        bgCard.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(bgCard)

        sweepLabel.numberOfLines = 0
        sweepLabel.textAlignment = .left
        sweepLabel.translatesAutoresizingMaskIntoConstraints = false
        bgCard.addSubview(sweepLabel)

        NSLayoutConstraint.activate([
            bgCard.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 3),
            bgCard.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -3),
            bgCard.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 14),
            bgCard.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -14),

            sweepLabel.topAnchor.constraint(equalTo: bgCard.topAnchor, constant: 8),
            sweepLabel.bottomAnchor.constraint(equalTo: bgCard.bottomAnchor, constant: -8),
            sweepLabel.leadingAnchor.constraint(equalTo: bgCard.leadingAnchor, constant: 12),
            sweepLabel.trailingAnchor.constraint(equalTo: bgCard.trailingAnchor, constant: -12)
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func apply(line: LyricLine, row: Int, activeIndex: Int, palette: ThemePalette, curMs: Double) {
        let isActive = (row == activeIndex)
        let dist = activeIndex >= 0 ? abs(row - activeIndex) : 2
        let targetFontSize: CGFloat = line.isBackground ? 16 : 21
        let targetWeight: UIFont.Weight = line.isBackground ? .semibold : .bold
        let targetFont = UIFont.systemFont(ofSize: targetFontSize, weight: targetWeight)
        if sweepLabel.font != targetFont {
            sweepLabel.font = targetFont
        }
        sweepLabel.baseColor = isActive ? palette.subText.withAlphaComponent(0.45) : palette.subText
        sweepLabel.highlightColor = palette.text
        sweepLabel.configure(line: line, isActive: isActive, curMs: curMs)

        let targetAlpha: CGFloat
        if isActive {
            targetAlpha = line.isBackground ? 0.85 : 1.0
        } else if dist == 1 {
            targetAlpha = line.isBackground ? 0.42 : 0.56
        } else if dist == 2 {
            targetAlpha = line.isBackground ? 0.26 : 0.36
        } else {
            targetAlpha = 0.22
        }

        let targetScale: CGFloat = isActive ? 1.0 : 0.92
        bgCard.alpha = targetAlpha
        bgCard.transform = CGAffineTransform(scaleX: targetScale, y: targetScale)
        bgCard.backgroundColor = isActive ? palette.lyricActiveBg : .clear
    }

    func applyEmpty(text: String, palette: ThemePalette) {
        sweepLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        sweepLabel.baseColor = palette.subText
        sweepLabel.highlightColor = palette.text
        sweepLabel.setPlainText(text, highlighted: false)
        bgCard.alpha = 1.0
        bgCard.transform = .identity
        bgCard.backgroundColor = .clear
    }
}

final class LyricsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let titleLabel = UILabel()
    private let subLabel = UILabel()
    private let modeBadge = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)
    private var displayLink: CADisplayLink?
    private var isVisible = false
    private var lastLineCount = 0

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return theme.palette.isDark ? .lightContent : .default
    }

    deinit {
        stopDisplayLink()
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        titleLabel.text = "Lời bài hát"
        titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        titleLabel.numberOfLines = 1

        subLabel.text = "Chưa chọn bài"
        subLabel.font = UIFont.systemFont(ofSize: 13)
        subLabel.numberOfLines = 1

        modeBadge.font = UIFont.systemFont(ofSize: 10.5, weight: .bold)
        modeBadge.layer.cornerRadius = 8
        modeBadge.clipsToBounds = true
        modeBadge.textAlignment = .center
        modeBadge.isHidden = true
        modeBadge.setContentHuggingPriority(.required, for: .horizontal)

        let titleRow = UIStackView(arrangedSubviews: [titleLabel, modeBadge])
        titleRow.axis = .horizontal
        titleRow.spacing = 8
        titleRow.alignment = .center

        let head = UIStackView(arrangedSubviews: [titleRow, subLabel])
        head.axis = .vertical
        head.spacing = 2
        head.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(head)

        tableView.backgroundColor = .clear
        tableView.separatorStyle = .none
        tableView.showsVerticalScrollIndicator = false
        tableView.rowHeight = UITableView.automaticDimension
        tableView.estimatedRowHeight = 48
        tableView.dataSource = self
        tableView.delegate = self
        tableView.register(LyricRowCell.self, forCellReuseIdentifier: "LyricRowCell")
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            head.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
            head.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            head.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            tableView.topAnchor.constraint(equalTo: head.bottomAnchor, constant: 8),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(reloadSong), name: .zmSongChanged, object: nil)
        nc.addObserver(self, selector: #selector(highlightActive), name: .zmLyricChanged, object: nil)
        nc.addObserver(self, selector: #selector(onPlaybackChanged), name: .zmPlaybackStateChanged, object: nil)
        nc.addObserver(self, selector: #selector(applyTheme), name: .zmThemeChanged, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)

        applyTheme()
        reloadSong()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let pad = max(24, tableView.bounds.height * 0.25)
        if abs(tableView.contentInset.top - pad) > 4 {
            tableView.contentInset = UIEdgeInsets(top: pad, left: 0, bottom: pad, right: 0)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isVisible = true
        updateDisplayLinkState()
        scrollToActive(animated: false)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        isVisible = false
        stopDisplayLink()
    }

    // MARK: - CADisplayLink lifecycle (0% CPU when paused / offscreen / backgrounded)

    private func updateDisplayLinkState() {
        let shouldRun = isVisible && svc.isPlaying && !svc.lyrics.isEmpty && UIApplication.shared.applicationState == .active
        if shouldRun {
            startDisplayLink()
        } else {
            stopDisplayLink()
        }
    }

    private func startDisplayLink() {
        if displayLink != nil { return }
        let dl = CADisplayLink(target: self, selector: #selector(onDisplayTick))
        dl.add(to: .main, forMode: .common)
        displayLink = dl
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    @objc private func onDisplayTick() {
        let activeIdx = svc.activeLyricIndex
        guard activeIdx >= 0, activeIdx < svc.lyrics.count else { return }
        let ip = IndexPath(row: activeIdx, section: 0)
        if let cell = tableView.cellForRow(at: ip) as? LyricRowCell {
            cell.sweepLabel.updateProgress(curMs: svc.preciseCurrentTimeMs())
        }
    }

    @objc private func onPlaybackChanged() {
        updateDisplayLinkState()
    }

    @objc private func onAppDidEnterBackground() {
        stopDisplayLink()
    }

    @objc private func onAppDidBecomeActive() {
        updateDisplayLinkState()
        if isVisible {
            onDisplayTick()
        }
    }

    @objc private func applyTheme() {
        let p = theme.palette
        view.backgroundColor = p.bg
        titleLabel.textColor = p.text
        subLabel.textColor = p.subText
        modeBadge.backgroundColor = p.accent.withAlphaComponent(p.isDark ? 0.24 : 0.14)
        modeBadge.textColor = p.accent
        setNeedsStatusBarAppearanceUpdate()
        tableView.reloadData()
    }

    @objc private func reloadSong() {
        titleLabel.text = svc.currentSong?.displayTitle ?? "Lời bài hát"
        subLabel.text = svc.currentSong?.displayArtist ?? "Chưa chọn bài"
        let hasWord = svc.lyrics.contains(where: { $0.isWordLevel })
        if svc.lyrics.isEmpty {
            modeBadge.isHidden = true
        } else {
            modeBadge.isHidden = false
            modeBadge.text = hasWord ? "  WORD-SYNC  " : "  LINE-SYNC  "
        }
        lastLineCount = svc.lyrics.count
        tableView.reloadData()
        updateDisplayLinkState()
        scrollToActive(animated: false)
    }

    @objc private func highlightActive() {
        if lastLineCount != svc.lyrics.count {
            lastLineCount = svc.lyrics.count
            tableView.reloadData()
        } else if !svc.lyrics.isEmpty {
            let p = theme.palette
            let activeIdx = svc.activeLyricIndex
            let curMs = svc.preciseCurrentTimeMs()
            let visible = tableView.indexPathsForVisibleRows ?? []
            UIView.animate(withDuration: 0.24, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
                for ip in visible where ip.row < self.svc.lyrics.count {
                    if let cell = self.tableView.cellForRow(at: ip) as? LyricRowCell {
                        cell.apply(line: self.svc.lyrics[ip.row], row: ip.row, activeIndex: activeIdx, palette: p, curMs: curMs)
                    }
                }
            }, completion: nil)
        }
        updateDisplayLinkState()
        scrollToActive(animated: true)
    }

    private func scrollToActive(animated: Bool) {
        let idx = svc.activeLyricIndex
        guard idx >= 0, idx < svc.lyrics.count, tableView.numberOfRows(inSection: 0) > idx else { return }
        let ip = IndexPath(row: idx, section: 0)
        tableView.scrollToRow(at: ip, at: .middle, animated: animated)
    }

    // MARK: - UITableViewDataSource / Delegate

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return max(1, svc.lyrics.count)
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = theme.palette
        guard let cell = tableView.dequeueReusableCell(withIdentifier: "LyricRowCell", for: indexPath) as? LyricRowCell else {
            return UITableViewCell()
        }
        if svc.lyrics.isEmpty {
            cell.applyEmpty(text: "Bài này chưa có lời đồng bộ.", palette: p)
            return cell
        }
        let line = svc.lyrics[indexPath.row]
        cell.apply(line: line, row: indexPath.row, activeIndex: svc.activeLyricIndex, palette: p, curMs: svc.preciseCurrentTimeMs())
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard indexPath.row < svc.lyrics.count else { return }
        let sec = max(0, (svc.lyrics[indexPath.row].startMs - (svc.currentSong?.offset_ms ?? 0)) / 1000.0)
        svc.seek(to: sec)
        if !svc.isPlaying { svc.resume() }
    }
}
