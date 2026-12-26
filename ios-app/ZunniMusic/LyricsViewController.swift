import UIKit

final class LyricsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let svc = MusicPlayerService.shared
    private let titleLabel = UILabel()
    private let subLabel = UILabel()
    private let tableView = UITableView(frame: .zero, style: .plain)

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.06, green: 0.06, blue: 0.09, alpha: 1.0)

        titleLabel.text = "Lời bài hát"
        titleLabel.textColor = .white
        titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .bold)

        subLabel.text = "Chưa chọn bài"
        subLabel.textColor = UIColor(white: 1.0, alpha: 0.6)
        subLabel.font = UIFont.systemFont(ofSize: 13)

        let head = UIStackView(arrangedSubviews: [titleLabel, subLabel])
        head.axis = .vertical
        head.spacing = 2
        head.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(head)

        tableView.backgroundColor = .clear
        tableView.separatorStyle = .none
        tableView.dataSource = self
        tableView.delegate = self
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "LyricCell")
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tableView)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            head.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
            head.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            head.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),

            tableView.topAnchor.constraint(equalTo: head.bottomAnchor, constant: 10),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: guide.bottomAnchor)
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(reloadSong), name: .zmSongChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(highlightActive), name: .zmLyricChanged, object: nil)
        reloadSong()
    }

    @objc private func reloadSong() {
        titleLabel.text = svc.currentSong?.displayTitle ?? "Lời bài hát"
        subLabel.text = svc.currentSong?.displayArtist ?? "Chưa chọn bài"
        tableView.reloadData()
    }

    @objc private func highlightActive() {
        tableView.reloadData()
        let idx = svc.activeLyricIndex
        if idx >= 0 && idx < svc.lyrics.count {
            let ip = IndexPath(row: idx, section: 0)
            tableView.scrollToRow(at: ip, at: .middle, animated: true)
        }
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return max(1, svc.lyrics.count)
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "LyricCell", for: indexPath)
        cell.selectionStyle = .none
        cell.textLabel?.numberOfLines = 0
        if svc.lyrics.isEmpty {
            cell.backgroundColor = .clear
            cell.textLabel?.text = "Bài này chưa có lời đồng bộ."
            cell.textLabel?.textColor = UIColor(white: 1.0, alpha: 0.45)
            cell.textLabel?.font = UIFont.systemFont(ofSize: 15)
            return cell
        }
        let line = svc.lyrics[indexPath.row]
        let isActive = indexPath.row == svc.activeLyricIndex
        cell.textLabel?.text = line.text
        cell.textLabel?.font = UIFont.systemFont(ofSize: isActive ? 20 : 17, weight: isActive ? .bold : .semibold)
        cell.textLabel?.textColor = isActive ? .white : UIColor(white: 1.0, alpha: indexPath.row < svc.activeLyricIndex ? 0.35 : 0.5)
        cell.backgroundColor = isActive ? UIColor(red: 0.98, green: 0.18, blue: 0.28, alpha: 0.16) : .clear
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard indexPath.row < svc.lyrics.count else { return }
        let sec = max(0, (svc.lyrics[indexPath.row].startMs - (svc.currentSong?.offset_ms ?? 0)) / 1000.0)
        svc.seek(to: sec)
        if !svc.isPlaying { svc.resume() }
    }
}
