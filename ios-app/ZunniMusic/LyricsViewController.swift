import UIKit

private final class LyricRowCell: UITableViewCell {
    let sweepLabel = WordSweepLabel()
    private let romanLabel = UILabel()
    private let stack = UIStackView()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        contentView.backgroundColor = .clear

        sweepLabel.numberOfLines = 0
        sweepLabel.textAlignment = .left
        sweepLabel.lineSpacing = 4.5

        romanLabel.numberOfLines = 0
        romanLabel.textAlignment = .left
        romanLabel.font = UIFont.systemFont(ofSize: 13, weight: .medium)
        romanLabel.isHidden = true

        stack.axis = .vertical
        stack.spacing = 4
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.addArrangedSubview(sweepLabel)
        stack.addArrangedSubview(romanLabel)
        contentView.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -12),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -24)
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func apply(line: LyricLine, row: Int, activeIndex: Int, palette: ThemePalette, curMs: Double, showRoman: Bool) {
        let isActive = (row == activeIndex)
        let isPreStart = (activeIndex < 0 && row == 0)
        let dist = activeIndex >= 0 ? abs(row - activeIndex) : row
        let targetFontSize: CGFloat = line.isBackground ? 17 : 24.5
        let targetWeight: UIFont.Weight = isActive ? .heavy : .bold
        let targetFont = UIFont.systemFont(ofSize: targetFontSize, weight: targetWeight)
        if sweepLabel.font != targetFont {
            sweepLabel.font = targetFont
        }
        sweepLabel.baseColor = isActive ? palette.text.withAlphaComponent(0.42) : palette.text
        sweepLabel.highlightColor = palette.text
        sweepLabel.configure(line: line, isActive: isActive, curMs: curMs)

        if showRoman, let roman = line.romanization, !roman.isEmpty {
            romanLabel.isHidden = false
            romanLabel.text = roman
            romanLabel.textColor = isActive ? palette.lyricHighlight : palette.text.withAlphaComponent(0.70)
        } else {
            romanLabel.isHidden = true
            romanLabel.text = nil
        }

        let targetAlpha: CGFloat
        if isActive {
            targetAlpha = line.isBackground ? 0.90 : 1.0
        } else if isPreStart {
            targetAlpha = 0.85
        } else if activeIndex >= 0 && row < activeIndex {
            // Past lines recede subtly softer than upcoming lines
            targetAlpha = dist == 1 ? 0.34 : (dist == 2 ? 0.22 : 0.14)
        } else if dist == 1 {
            targetAlpha = line.isBackground ? 0.42 : 0.50
        } else if dist == 2 {
            targetAlpha = line.isBackground ? 0.26 : 0.30
        } else {
            targetAlpha = 0.18
        }

        // Keep left margin locked flush (NO centered scale transform shifting left edge!)
        stack.transform = .identity
        stack.alpha = targetAlpha
    }

    func pulseTap() {
        let orig = contentView.backgroundColor
        contentView.layer.cornerRadius = 12
        contentView.backgroundColor = UIColor(white: 1.0, alpha: 0.12)
        UIView.animate(withDuration: 0.28, delay: 0, options: [.allowUserInteraction, .curveEaseOut], animations: {
            self.contentView.backgroundColor = orig ?? .clear
        }, completion: nil)
    }

    func applyEmpty(text: String, palette: ThemePalette) {
        sweepLabel.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        sweepLabel.baseColor = palette.subText
        sweepLabel.highlightColor = palette.text
        sweepLabel.setPlainText(text, highlighted: false)
        romanLabel.isHidden = true
        stack.alpha = 1.0
        stack.transform = .identity
    }
}

final class LyricsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let theme = ThemeManager.shared
    private let tableMaskHost = UIView()
    private let tableFadeMask = CAGradientLayer()
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let emptyBox = UIStackView()
    private let emptyTitleLbl = UILabel()
    private let emptySubLbl = UILabel()
    private let requestBtn = UIButton(type: .system)
    private var sendingRequestVideoId: String?
    private let romanBtn = UIButton(type: .system)
    private var displayLink: CADisplayLink?
    private var isVisible = false
    private var lastLineCount = 0
    private var lastUserScrollAt: Date = .distantPast
    var embeddedMode = true

    private var activePalette: ThemePalette {
        return embeddedMode ? theme.nowPlayingPalette : theme.palette
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return activePalette.isDark ? .lightContent : .default
    }

    deinit {
        stopDisplayLink()
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        tableMaskHost.backgroundColor = .clear
        tableMaskHost.translatesAutoresizingMaskIntoConstraints = false
        tableFadeMask.colors = [
            UIColor.clear.cgColor,
            UIColor.white.cgColor,
            UIColor.white.cgColor,
            UIColor.clear.cgColor
        ]
        tableFadeMask.locations = [0.0, 0.08, 0.86, 1.0]
        tableFadeMask.startPoint = CGPoint(x: 0.5, y: 0.0)
        tableFadeMask.endPoint = CGPoint(x: 0.5, y: 1.0)
        tableMaskHost.layer.mask = tableFadeMask
        view.addSubview(tableMaskHost)

        tableView.backgroundColor = .clear
        tableView.separatorStyle = .none
        tableView.showsVerticalScrollIndicator = false
        tableView.rowHeight = UITableView.automaticDimension
        tableView.estimatedRowHeight = 62
        tableView.dataSource = self
        tableView.delegate = self
        tableView.register(LyricRowCell.self, forCellReuseIdentifier: "LyricRowCell")
        tableView.translatesAutoresizingMaskIntoConstraints = false
        tableMaskHost.addSubview(tableView)

        // Interactive empty state (matching Karaoke Web "Yêu cầu lời đồng bộ")
        emptyBox.axis = .vertical
        emptyBox.alignment = .center
        emptyBox.spacing = 12
        emptyBox.translatesAutoresizingMaskIntoConstraints = false
        emptyBox.isHidden = true

        emptyTitleLbl.text = "Chưa có lời đồng bộ"
        emptyTitleLbl.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        emptyTitleLbl.textAlignment = .center

        emptySubLbl.text = "Gửi yêu cầu để hệ thống tự căn lời từng chữ giống web Karaoke Studio."
        emptySubLbl.font = UIFont.systemFont(ofSize: 14)
        emptySubLbl.textAlignment = .center
        emptySubLbl.numberOfLines = 0

        requestBtn.setTitle("Yêu cầu lời đồng bộ", for: .normal)
        requestBtn.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        requestBtn.layer.cornerRadius = 21
        requestBtn.contentEdgeInsets = UIEdgeInsets(top: 11, left: 22, bottom: 11, right: 22)
        requestBtn.addTarget(self, action: #selector(onTapRequestLyrics), for: .touchUpInside)
        requestBtn.enableSpringTap()

        let emptyIcon = UIImageView(image: TabIcons.lyricsBubble())
        emptyIcon.tag = 701
        emptyIcon.contentMode = .scaleAspectFit
        emptyIcon.widthAnchor.constraint(equalToConstant: 30).isActive = true
        emptyIcon.heightAnchor.constraint(equalToConstant: 30).isActive = true
        emptyBox.addArrangedSubview(emptyIcon)
        emptyBox.setCustomSpacing(10, after: emptyIcon)
        emptyBox.addArrangedSubview(emptyTitleLbl)
        emptyBox.addArrangedSubview(emptySubLbl)
        emptyBox.addArrangedSubview(requestBtn)
        emptyBox.setCustomSpacing(18, after: emptySubLbl)
        view.addSubview(emptyBox)

        // Small floating circular Romanization toggle button (BitChord style)
        romanBtn.setTitle("Aa", for: .normal)
        romanBtn.titleLabel?.font = UIFont.systemFont(ofSize: 13, weight: .bold)
        romanBtn.layer.cornerRadius = 18
        romanBtn.layer.borderWidth = 1
        romanBtn.layer.shadowColor = UIColor.black.cgColor
        romanBtn.layer.shadowOpacity = 0.28
        romanBtn.layer.shadowOffset = CGSize(width: 0, height: 2)
        romanBtn.layer.shadowRadius = 6
        romanBtn.translatesAutoresizingMaskIntoConstraints = false
        romanBtn.addTarget(self, action: #selector(onToggleRoman), for: .touchUpInside)
        romanBtn.enableSpringTap()
        view.addSubview(romanBtn)

        NSLayoutConstraint.activate([
            tableMaskHost.topAnchor.constraint(equalTo: view.topAnchor),
            tableMaskHost.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableMaskHost.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableMaskHost.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            tableView.topAnchor.constraint(equalTo: tableMaskHost.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: tableMaskHost.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: tableMaskHost.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: tableMaskHost.bottomAnchor),

            romanBtn.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -18),
            romanBtn.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -12),
            romanBtn.widthAnchor.constraint(equalToConstant: 36),
            romanBtn.heightAnchor.constraint(equalToConstant: 36),

            emptyBox.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -12),
            emptyBox.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            emptyBox.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32)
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
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        tableFadeMask.frame = tableMaskHost.bounds
        CATransaction.commit()
        let pad = max(24, tableView.bounds.height * 0.24)
        if abs(tableView.contentInset.top - pad) > 4 {
            tableView.contentInset = UIEdgeInsets(top: pad, left: 0, bottom: pad + 18, right: 0)
        }
    }

    func setActive(_ active: Bool) {
        isVisible = active
        updateDisplayLinkState()
        if active {
            scrollToActive(animated: false)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !embeddedMode { setActive(true) }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if !embeddedMode { setActive(false) }
    }

    @objc private func onToggleRoman() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        svc.romanizationEnabled.toggle()
        UIView.animate(withDuration: 0.20, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
            self.syncRomanBtn()
        }, completion: nil)
        romanBtn.zmPopBounce(scale: 1.14)
        tableView.reloadData()
    }

    private func syncRomanBtn() {
        let p = activePalette
        let hasRoman = svc.lyrics.contains(where: { $0.romanization != nil })
        romanBtn.isHidden = !hasRoman
        let on = svc.romanizationEnabled
        romanBtn.backgroundColor = on ? p.accent : UIColor(white: 1.0, alpha: 0.14)
        romanBtn.layer.borderColor = (on ? p.accent : UIColor(white: 1.0, alpha: 0.24)).cgColor
        romanBtn.setTitleColor(on ? .white : p.text, for: .normal)
    }

    private func updateDisplayLinkState() {
        let shouldRun = isVisible && svc.isPlaying && !svc.lyrics.isEmpty && UIApplication.shared.applicationState == .active
        if shouldRun {
            if displayLink == nil {
                let dl = CADisplayLink(target: self, selector: #selector(onDisplayTick))
                dl.add(to: .main, forMode: .common)
                displayLink = dl
            }
        } else {
            stopDisplayLink()
        }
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

    @objc private func onPlaybackChanged() { updateDisplayLinkState() }
    @objc private func onAppDidEnterBackground() { stopDisplayLink() }
    @objc private func onAppDidBecomeActive() {
        updateDisplayLinkState()
        if isVisible { onDisplayTick() }
    }

    private func syncEmptyState() {
        let p = activePalette
        let isEmpty = svc.lyrics.isEmpty
        emptyBox.isHidden = !isEmpty
        tableView.isHidden = isEmpty
        guard isEmpty else { return }
        (emptyBox.viewWithTag(701) as? UIImageView)?.tintColor = p.subText.withAlphaComponent(0.75)
        emptyTitleLbl.textColor = p.text
        emptySubLbl.textColor = p.subText
        guard let song = svc.currentSong, !song.video_id.hasPrefix("local:") else {
            requestBtn.isHidden = true
            return
        }
        requestBtn.isHidden = false
        let alreadySent = svc.hasRequestedLyrics(song.video_id)
        if sendingRequestVideoId == song.video_id {
            requestBtn.setTitle("Đang gửi yêu cầu...", for: .normal)
            requestBtn.isEnabled = false
            requestBtn.backgroundColor = UIColor(white: 1.0, alpha: 0.16)
            requestBtn.setTitleColor(p.text, for: .normal)
        } else if alreadySent {
            requestBtn.setTitle("✓ Đã gửi yêu cầu lời", for: .normal)
            requestBtn.isEnabled = false
            requestBtn.backgroundColor = UIColor(red: 0.12, green: 0.72, blue: 0.36, alpha: 0.25)
            requestBtn.setTitleColor(UIColor(red: 0.55, green: 0.96, blue: 0.70, alpha: 1.0), for: .normal)
        } else {
            requestBtn.setTitle("Yêu cầu lời đồng bộ", for: .normal)
            requestBtn.isEnabled = true
            requestBtn.backgroundColor = p.accent
            requestBtn.setTitleColor(.white, for: .normal)
        }
    }

    @objc private func onTapRequestLyrics() {
        guard let song = svc.currentSong,
              sendingRequestVideoId != song.video_id,
              !svc.hasRequestedLyrics(song.video_id) else { return }
        let reqVid = song.video_id
        sendingRequestVideoId = reqVid
        syncEmptyState()
        svc.requestLyricsAlignment(for: song) { [weak self] ok, msg in
            guard let self = self else { return }
            if self.sendingRequestVideoId == reqVid {
                self.sendingRequestVideoId = nil
            }
            self.syncEmptyState()
            let a = UIAlertController(title: ok ? "Đã gửi yêu cầu" : "Không gửi được", message: msg, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default))
            self.present(a, animated: true)
        }
    }

    @objc private func applyTheme() {
        view.backgroundColor = embeddedMode ? .clear : activePalette.bg
        syncRomanBtn()
        syncEmptyState()
        tableView.reloadData()
    }

    @objc private func reloadSong() {
        lastLineCount = svc.lyrics.count
        syncRomanBtn()
        syncEmptyState()
        tableView.reloadData()
        updateDisplayLinkState()
        scrollToActive(animated: false)
    }

    @objc private func highlightActive() {
        if lastLineCount != svc.lyrics.count {
            lastLineCount = svc.lyrics.count
            tableView.reloadData()
        } else if !svc.lyrics.isEmpty {
            let p = activePalette
            let activeIdx = svc.activeLyricIndex
            let curMs = svc.preciseCurrentTimeMs()
            let showRoman = svc.romanizationEnabled
            let visible = tableView.indexPathsForVisibleRows ?? []
            UIView.animate(withDuration: 0.28, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: {
                for ip in visible where ip.row < self.svc.lyrics.count {
                    if let cell = self.tableView.cellForRow(at: ip) as? LyricRowCell {
                        cell.apply(line: self.svc.lyrics[ip.row], row: ip.row, activeIndex: activeIdx, palette: p, curMs: curMs, showRoman: showRoman)
                    }
                }
            }, completion: nil)
        }
        syncRomanBtn()
        syncEmptyState()
        updateDisplayLinkState()
        scrollToActive(animated: true)
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        lastUserScrollAt = Date()
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        lastUserScrollAt = Date()
    }

    private func scrollToActive(animated: Bool) {
        if animated && (tableView.isDragging || tableView.isDecelerating || Date().timeIntervalSince(lastUserScrollAt) < 4.0) {
            return
        }
        let idx = svc.activeLyricIndex
        guard idx >= 0, idx < svc.lyrics.count, tableView.numberOfRows(inSection: 0) > idx else { return }
        let ip = IndexPath(row: idx, section: 0)
        guard animated else {
            tableView.scrollToRow(at: ip, at: .middle, animated: false)
            return
        }
        let rowRect = tableView.rectForRow(at: ip)
        let anchorY = tableView.bounds.height * 0.30
        let minOffsetY = -tableView.contentInset.top
        let maxOffsetY = max(minOffsetY, tableView.contentSize.height - tableView.bounds.height + tableView.contentInset.bottom)
        let targetY = min(maxOffsetY, max(minOffsetY, rowRect.midY - anchorY))
        UIView.animate(
            withDuration: 0.48,
            delay: 0,
            usingSpringWithDamping: 0.88,
            initialSpringVelocity: 0.2,
            options: [.allowUserInteraction, .beginFromCurrentState],
            animations: {
                self.tableView.contentOffset = CGPoint(x: 0, y: targetY)
            },
            completion: nil
        )
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return svc.lyrics.count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let p = activePalette
        guard let cell = tableView.dequeueReusableCell(withIdentifier: "LyricRowCell", for: indexPath) as? LyricRowCell else {
            return UITableViewCell()
        }
        if svc.lyrics.isEmpty {
            cell.applyEmpty(text: "Bài này chưa có lời đồng bộ.", palette: p)
            return cell
        }
        cell.apply(line: svc.lyrics[indexPath.row], row: indexPath.row, activeIndex: svc.activeLyricIndex, palette: p, curMs: svc.preciseCurrentTimeMs(), showRoman: svc.romanizationEnabled)
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard indexPath.row < svc.lyrics.count else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if let cell = tableView.cellForRow(at: indexPath) as? LyricRowCell {
            cell.pulseTap()
        }
        lastUserScrollAt = .distantPast
        let sec = max(0, (svc.lyrics[indexPath.row].startMs - (svc.currentSong?.offset_ms ?? 0)) / 1000.0)
        svc.seek(to: sec)
        if !svc.isPlaying { svc.resume() }
    }
}
