use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

const ALLOWED_MEDIA_FILES: &[&str] = &["instrumental.mp3", "vocals.mp3", "original.mp3"];
const MIN_VALID_AUDIO_BYTES: u64 = 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const BYTES_PER_GB: u64 = 1024 * 1024 * 1024;

pub struct MediaCacheState {
    pub cache_root: PathBuf,
    pub port: u16,
    in_flight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MediaCacheStats {
    pub dir: String,
    pub files: u64,
    pub bytes: u64,
    pub max_cache_gb: u32,
}

impl MediaCacheState {
    pub fn new(cache_root: PathBuf, port: u16) -> Self {
        Self {
            cache_root,
            port,
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn local_media_url(&self, video_id: &str, filename: &str) -> String {
        format!("{}/media/{}/{}", self.base_url(), video_id, filename)
    }

    fn lock_for(&self, key: &str) -> Arc<Mutex<()>> {
        let mut map = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn ensure_cached(
        &self,
        video_id: &str,
        filename: &str,
        source_url: &str,
        allowed_hosts: &[String],
        max_cache_gb: u32,
    ) -> Result<String, String> {
        let vid = validate_video_id(video_id)?;
        let fname = validate_media_filename(filename)?;
        let host = extract_https_host(source_url)
            .ok_or_else(|| "Source URL must use HTTPS".to_string())?;
        if !allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
            return Err(format!("Blocked untrusted media host: {host}"));
        }

        let lock_key = format!("{vid}/{fname}");
        let file_lock = self.lock_for(&lock_key);
        let _guard = file_lock.lock().unwrap_or_else(|e| e.into_inner());

        let song_dir = self.cache_root.join(&vid);
        let target = song_dir.join(fname);

        if let Ok(meta) = fs::metadata(&target) {
            if meta.is_file() && meta.len() >= MIN_VALID_AUDIO_BYTES {
                touch_modified(&target);
                return Ok(self.local_media_url(&vid, fname));
            }
        }

        fs::create_dir_all(&song_dir)
            .map_err(|e| format!("Cannot create cache folder for {vid}: {e}"))?;

        let tmp_path = song_dir.join(format!("{fname}.part"));
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(90))
            .build();

        let resp = agent
            .get(source_url)
            .call()
            .map_err(|e| format!("Download failed for {vid}/{fname}: {e}"))?;

        if resp.status() != 200 {
            return Err(format!(
                "Unexpected HTTP status {} for {vid}/{fname}",
                resp.status()
            ));
        }

        let write_result = (|| -> Result<u64, String> {
            let mut reader = resp.into_reader();
            let mut out = File::create(&tmp_path)
                .map_err(|e| format!("Cannot create temp file: {e}"))?;
            let bytes = std::io::copy(&mut reader, &mut out)
                .map_err(|e| format!("Stream copy failed: {e}"))?;
            out.flush().map_err(|e| format!("Flush failed: {e}"))?;
            Ok(bytes)
        })();

        match write_result {
            Ok(bytes) if bytes >= MIN_VALID_AUDIO_BYTES => {
                if target.exists() {
                    let _ = fs::remove_file(&target);
                }
                fs::rename(&tmp_path, &target)
                    .map_err(|e| format!("Cannot finalize cache file: {e}"))?;
                touch_modified(&target);
                enforce_cache_limit(&self.cache_root, max_cache_gb, Some(&vid));
                Ok(self.local_media_url(&vid, fname))
            }
            Ok(bytes) => {
                let _ = fs::remove_file(&tmp_path);
                Err(format!("Downloaded file too small ({bytes} bytes)"))
            }
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                Err(err)
            }
        }
    }

    pub fn stats(&self, max_cache_gb: u32) -> MediaCacheStats {
        let mut files: u64 = 0;
        let mut bytes: u64 = 0;
        if let Ok(entries) = fs::read_dir(&self.cache_root) {
            for entry in entries.flatten() {
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    for f in sub.flatten() {
                        if let Ok(meta) = f.metadata() {
                            if meta.is_file() {
                                files += 1;
                                bytes += meta.len();
                            }
                        }
                    }
                }
            }
        }
        MediaCacheStats {
            dir: self.cache_root.to_string_lossy().to_string(),
            files,
            bytes,
            max_cache_gb,
        }
    }

    pub fn clear(&self) -> u64 {
        let mut freed: u64 = 0;
        if let Ok(entries) = fs::read_dir(&self.cache_root) {
            for entry in entries.flatten() {
                let path = entry.path();
                freed += dir_size(&path);
                let _ = fs::remove_dir_all(&path);
            }
        }
        freed
    }
}

pub fn validate_video_id(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 64 {
        return Err("Invalid video_id length".to_string());
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid video_id characters".to_string());
    }
    Ok(s.to_string())
}

pub fn validate_media_filename(raw: &str) -> Result<&'static str, String> {
    let s = raw.trim();
    for allowed in ALLOWED_MEDIA_FILES {
        if *allowed == s {
            return Ok(*allowed);
        }
    }
    Err(format!("Disallowed media filename: {s}"))
}

pub fn extract_https_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if authority.starts_with('[') {
        return None;
    } else {
        authority.split(':').next()?
    };
    if host.is_empty() {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

fn touch_modified(path: &Path) {
    if let Ok(file) = File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

fn dir_size(path: &Path) -> u64 {
    let mut total: u64 = 0;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total += meta.len();
                } else if meta.is_dir() {
                    total += dir_size(&entry.path());
                }
            }
        }
    }
    total
}

fn dir_stats(path: &Path) -> (u64, SystemTime) {
    let mut size: u64 = 0;
    let mut newest = SystemTime::UNIX_EPOCH;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    size += meta.len();
                    if let Ok(m) = meta.modified() {
                        if m > newest {
                            newest = m;
                        }
                    }
                }
            }
        }
    }
    (size, newest)
}

fn enforce_cache_limit(cache_root: &Path, max_cache_gb: u32, keep_vid: Option<&str>) {
    if max_cache_gb == 0 {
        return;
    }
    let max_bytes = u64::from(max_cache_gb).saturating_mul(BYTES_PER_GB);
    let mut items: Vec<(String, PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    let Ok(entries) = fs::read_dir(cache_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let (size, newest) = dir_stats(&path);
        total_bytes = total_bytes.saturating_add(size);
        items.push((name, path, size, newest));
    }

    if total_bytes <= max_bytes {
        return;
    }

    // Oldest accessed/modified song directories are evicted first (LRU).
    items.sort_by_key(|item| item.3);
    for (name, path, size, _) in items {
        if total_bytes <= max_bytes {
            break;
        }
        if keep_vid == Some(name.as_str()) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
        }
    }
}

pub fn start_local_media_server(cache_root: PathBuf) -> Result<u16, String> {
    fs::create_dir_all(&cache_root)
        .map_err(|e| format!("Cannot create media cache root: {e}"))?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Cannot bind local media cache server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Cannot read local media cache address: {e}"))?
        .port();

    thread::spawn(move || {
        for incoming in listener.incoming() {
            if let Ok(stream) = incoming {
                let root = cache_root.clone();
                thread::spawn(move || {
                    let _ = handle_client(stream, &root);
                });
            }
        }
    });

    Ok(port)
}

fn cors_headers() -> &'static str {
    "Access-Control-Allow-Origin: *\r\n\
     Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
     Access-Control-Allow-Headers: Range, Content-Type\r\n\
     Access-Control-Expose-Headers: Content-Range, Accept-Ranges, Content-Length\r\n"
}

fn write_simple_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         {}\r\n",
        body.len(),
        cors_headers()
    );
    stream.write_all(header.as_bytes())?;
    if !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    // Only single byte-range requests are supported for media playback.
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed: u64 = end_s.parse().ok()?;
        parsed.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn handle_client(mut stream: TcpStream, cache_root: &Path) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("");

    let mut range_header: Option<String> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    if method.eq_ignore_ascii_case("OPTIONS") {
        let header = format!(
            "HTTP/1.1 204 No Content\r\n\
             Content-Length: 0\r\n\
             Connection: close\r\n\
             {}\r\n",
            cors_headers()
        );
        stream.write_all(header.as_bytes())?;
        return stream.flush();
    }

    if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD") {
        return write_simple_response(
            &mut stream,
            "405 Method Not Allowed",
            "application/json",
            br#"{"error":"Method not allowed"}"#,
        );
    }

    let path = raw_target.split('?').next().unwrap_or("");
    if path == "/healthz" {
        let body = br#"{"ok":true,"service":"karaoke-local-cache"}"#;
        return write_simple_response(
            &mut stream,
            "200 OK",
            "application/json",
            if method.eq_ignore_ascii_case("HEAD") {
                &[]
            } else {
                body
            },
        );
    }

    let Some(rest) = path.strip_prefix("/media/") else {
        return write_simple_response(
            &mut stream,
            "404 Not Found",
            "application/json",
            br#"{"error":"Not found"}"#,
        );
    };
    let Some((raw_vid, raw_file)) = rest.split_once('/') else {
        return write_simple_response(
            &mut stream,
            "400 Bad Request",
            "application/json",
            br#"{"error":"Invalid media path"}"#,
        );
    };
    if raw_file.contains('/') {
        return write_simple_response(
            &mut stream,
            "400 Bad Request",
            "application/json",
            br#"{"error":"Invalid media path"}"#,
        );
    }

    let (vid, fname) = match (validate_video_id(raw_vid), validate_media_filename(raw_file)) {
        (Ok(v), Ok(f)) => (v, f),
        _ => {
            return write_simple_response(
                &mut stream,
                "400 Bad Request",
                "application/json",
                br#"{"error":"Invalid media identifier"}"#,
            );
        }
    };

    let file_path = cache_root.join(&vid).join(fname);
    let Ok(mut file) = File::open(&file_path) else {
        return write_simple_response(
            &mut stream,
            "404 Not Found",
            "application/json",
            br#"{"error":"Media not cached"}"#,
        );
    };
    let total_len = file.metadata()?.len();
    touch_modified(&file_path);

    let (status_line, start, end, content_range_hdr) = if let Some(rh) = range_header.as_deref() {
        match parse_byte_range(rh, total_len) {
            Some((s, e)) => (
                "206 Partial Content",
                s,
                e,
                format!("Content-Range: bytes {s}-{e}/{total_len}\r\n"),
            ),
            None => {
                let hdr = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\n\
                     Content-Range: bytes */{total_len}\r\n\
                     Content-Length: 0\r\n\
                     Connection: close\r\n\
                     {}\r\n",
                    cors_headers()
                );
                stream.write_all(hdr.as_bytes())?;
                return stream.flush();
            }
        }
    } else if total_len == 0 {
        return write_simple_response(&mut stream, "200 OK", "audio/mpeg", &[]);
    } else {
        ("200 OK", 0, total_len - 1, String::new())
    };

    let send_len = end - start + 1;
    let header = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: audio/mpeg\r\n\
         Accept-Ranges: bytes\r\n\
         Cache-Control: private, max-age=86400\r\n\
         {content_range_hdr}\
         Content-Length: {send_len}\r\n\
         Connection: close\r\n\
         {}\r\n",
        cors_headers()
    );
    stream.write_all(header.as_bytes())?;

    if method.eq_ignore_ascii_case("HEAD") {
        return stream.flush();
    }

    file.seek(SeekFrom::Start(start))?;
    let mut remaining = send_len;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        let n = file.read(&mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        stream.write_all(&buf[..n])?;
        remaining -= n as u64;
    }
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ids_and_filenames() {
        assert!(validate_video_id("hGu7BVQy5G0").is_ok());
        assert!(validate_video_id("0pXU75B6R-g").is_ok());
        assert!(validate_video_id("../etc/passwd").is_err());
        assert!(validate_video_id("").is_err());
        assert_eq!(validate_media_filename("instrumental.mp3").unwrap(), "instrumental.mp3");
        assert_eq!(validate_media_filename("vocals.mp3").unwrap(), "vocals.mp3");
        assert_eq!(validate_media_filename("original.mp3").unwrap(), "original.mp3");
        assert!(validate_media_filename("meta.json").is_err());
        assert!(validate_media_filename("../vocals.mp3").is_err());
    }

    #[test]
    fn extracts_https_host_and_blocks_spoofing() {
        assert_eq!(
            extract_https_host("https://karaoke-media-gateway.karaohyeah.workers.dev/media/abc/vocals.mp3?sig=1"),
            Some("karaoke-media-gateway.karaohyeah.workers.dev".to_string())
        );
        assert_eq!(extract_https_host("http://127.0.0.1:8000/test"), None);
        assert_eq!(extract_https_host("https://trusted.com@evil.com/x.mp3"), None);
    }

    #[test]
    fn parses_byte_ranges_correctly() {
        assert_eq!(parse_byte_range("bytes=0-1", 1000), Some((0, 1)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-200", 1000), Some((800, 999)));
        assert_eq!(parse_byte_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1001", 1000), None);
        assert_eq!(parse_byte_range("bytes=0-1, 2-3", 1000), None);
    }
}
