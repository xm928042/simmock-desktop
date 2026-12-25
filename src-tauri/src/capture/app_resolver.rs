//! Pure-Rust (100% safe, `#![forbid(unsafe_code)]`) cross-platform client process attribution
//! for captured proxy connections.
//!
//! Resolves the owning local application for accepted loopback TCP sockets without introducing
//! any unsafe code or extra Cargo dependencies:
//! - macOS: `netstat -anv -p tcp` + `ps -p <pid> -o comm=` (via `background_std_command`)
//! - Linux: `/proc/net/tcp{,6}` inode lookup + `/proc/<pid>/fd/*` + `/proc/<pid>/exe`
//! - Windows: `netstat -ano -p tcp` + `tasklist /FI "PID eq <pid>" /FO CSV /NH` (hidden window)
//!
//! Resolution always runs asynchronously via `spawn_blocking` with a short snapshot TTL cache
//! (`200ms`), PID identity cache (`5s`), and bounded wait (`250ms`) so forwarding is never stalled.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::watch;

use crate::capture::types::ClientAppKind;

/// Canonical key used for unattributed entries (disabled lookup, failed lookup, or legacy rows).
pub const UNKNOWN_CLIENT_APP_ID: &str = "__unknown__";
/// Canonical key used for SimMock replay traffic.
pub const REPLAY_CLIENT_APP_ID: &str = "simmock:replay";
/// Display name used for SimMock replay traffic.
pub const REPLAY_CLIENT_APP_NAME: &str = "SimMock";

const SOCKET_CACHE_TTL: Duration = Duration::from_millis(200);
const PID_CACHE_TTL: Duration = Duration::from_secs(5);
const PID_CACHE_MAX_ENTRIES: usize = 512;
const RESOLVE_WAIT_TIMEOUT: Duration = Duration::from_millis(250);

/// Resolved client application attribution attached to a single TCP connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientAppInfo {
    pub app_id: Option<String>,
    pub app_name: Option<String>,
    pub pid: Option<u32>,
    pub kind: ClientAppKind,
}

impl ClientAppInfo {
    #[must_use]
    pub fn unknown() -> Self {
        Self {
            app_id: None,
            app_name: None,
            pid: None,
            kind: ClientAppKind::Unknown,
        }
    }

    #[must_use]
    pub fn remote_device(ip: IpAddr) -> Self {
        let normalized = normalize_ip(ip);
        let ip_str = normalized.to_string();
        Self {
            app_id: Some(format!("remote:{ip_str}")),
            app_name: Some(ip_str),
            pid: None,
            kind: ClientAppKind::RemoteDevice,
        }
    }

    #[must_use]
    pub fn replay() -> Self {
        Self {
            app_id: Some(REPLAY_CLIENT_APP_ID.to_string()),
            app_name: Some(REPLAY_CLIENT_APP_NAME.to_string()),
            pid: Some(std::process::id()),
            kind: ClientAppKind::Replay,
        }
    }

    #[must_use]
    pub fn local(app_id: String, app_name: String, pid: u32) -> Self {
        Self {
            app_id: Some(app_id),
            app_name: Some(app_name),
            pid: Some(pid),
            kind: ClientAppKind::LocalApp,
        }
    }
}

/// Async handle shared across every HTTP request or CONNECT tunnel frame on one TCP connection.
#[derive(Clone)]
pub struct ConnectionAppHandle {
    rx: watch::Receiver<Option<ClientAppInfo>>,
    fallback: ClientAppInfo,
}

impl ConnectionAppHandle {
    #[must_use]
    pub fn immediate(info: ClientAppInfo) -> Self {
        let (_tx, rx) = watch::channel(Some(info.clone()));
        Self { rx, fallback: info }
    }

    #[must_use]
    pub fn unknown() -> Self {
        Self::immediate(ClientAppInfo::unknown())
    }

    /// Returns the resolved application info, waiting at most `250ms` for background lookup.
    pub async fn get(&self) -> ClientAppInfo {
        if let Some(info) = self.rx.borrow().clone() {
            return info;
        }
        let mut rx = self.rx.clone();
        let wait_fut = async move {
            loop {
                if let Some(info) = rx.borrow().clone() {
                    return info;
                }
                if rx.changed().await.is_err() {
                    return self.fallback.clone();
                }
            }
        };
        tokio::time::timeout(RESOLVE_WAIT_TIMEOUT, wait_fut)
            .await
            .unwrap_or_else(|_| self.fallback.clone())
    }
}

#[derive(Default)]
struct ResolverCache {
    socket_map: HashMap<(u16, u16), u32>,
    socket_refreshed_at: Option<Instant>,
    pid_cache: HashMap<u32, (String, String, Instant)>,
}

/// Cached, non-blocking client process resolver shared by the proxy accept loop.
#[derive(Default)]
pub struct ClientAppResolver {
    cache: Mutex<ResolverCache>,
    refresh_lock: Mutex<()>,
    pid_lookup_lock: Mutex<()>,
}

impl ClientAppResolver {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts non-blocking attribution for a newly accepted TCP connection while the socket is alive.
    pub fn resolve_connection_async(
        self: &Arc<Self>,
        client_addr: SocketAddr,
        local_addr: SocketAddr,
        enabled: bool,
    ) -> ConnectionAppHandle {
        if !enabled {
            return ConnectionAppHandle::unknown();
        }
        let client_ip = normalize_ip(client_addr.ip());
        let local_ip = normalize_ip(local_addr.ip());
        if !client_ip.is_loopback() && client_ip != local_ip {
            return ConnectionAppHandle::immediate(ClientAppInfo::remote_device(client_ip));
        }

        let (tx, rx) = watch::channel(None);
        let resolver = Arc::clone(self);
        let client_port = client_addr.port();
        let proxy_port = local_addr.port();

        tokio::task::spawn_blocking(move || {
            let resolved = resolver
                .lookup_local_socket(client_port, proxy_port)
                .unwrap_or_else(ClientAppInfo::unknown);
            let _ = tx.send(Some(resolved));
        });

        ConnectionAppHandle {
            rx,
            fallback: ClientAppInfo::unknown(),
        }
    }

    fn cached_socket_pid(&self, key: (u16, u16)) -> Option<u32> {
        let guard = self.cache.lock().ok()?;
        let cache_fresh = guard
            .socket_refreshed_at
            .is_some_and(|ts| ts.elapsed() < SOCKET_CACHE_TTL);
        if cache_fresh {
            guard.socket_map.get(&key).copied()
        } else {
            None
        }
    }

    fn cached_pid_identity(&self, pid: u32) -> Option<(String, String)> {
        let guard = self.cache.lock().ok()?;
        let (app_id, app_name, ts) = guard.pid_cache.get(&pid)?;
        if ts.elapsed() < PID_CACHE_TTL {
            Some((app_id.clone(), app_name.clone()))
        } else {
            None
        }
    }

    fn lookup_local_socket(&self, client_port: u16, proxy_port: u16) -> Option<ClientAppInfo> {
        let key = (client_port, proxy_port);
        let pid = self
            .cached_socket_pid(key)
            .or_else(|| self.refresh_and_find_pid(key, proxy_port))?;

        let (app_id, app_name) = self.resolve_pid_identity(pid)?;
        Some(ClientAppInfo::local(app_id, app_name, pid))
    }

    fn refresh_and_find_pid(&self, key: (u16, u16), proxy_port: u16) -> Option<u32> {
        let _refresh_guard = self.refresh_lock.lock().ok()?;
        if let Some(pid) = self.cached_socket_pid(key) {
            return Some(pid);
        }
        let refreshed = snapshot_tcp_clients_to_port(proxy_port);
        let matched = refreshed.get(&key).copied();
        if let Ok(mut guard) = self.cache.lock() {
            guard.socket_map = refreshed;
            guard.socket_refreshed_at = Some(Instant::now());
        }
        matched
    }

    fn resolve_pid_identity(&self, pid: u32) -> Option<(String, String)> {
        if let Some(cached) = self.cached_pid_identity(pid) {
            return Some(cached);
        }

        let _pid_guard = self.pid_lookup_lock.lock().ok()?;
        if let Some(cached) = self.cached_pid_identity(pid) {
            return Some(cached);
        }

        let exe_path = lookup_process_exe_path(pid)?;
        let identity = normalize_process_identity(&exe_path);

        if let Ok(mut guard) = self.cache.lock() {
            if guard.pid_cache.len() >= PID_CACHE_MAX_ENTRIES {
                guard.pid_cache.retain(|_, (_, _, ts)| ts.elapsed() < PID_CACHE_TTL);
                if guard.pid_cache.len() >= PID_CACHE_MAX_ENTRIES {
                    guard.pid_cache.clear();
                }
            }
            guard
                .pid_cache
                .insert(pid, (identity.0.clone(), identity.1.clone(), Instant::now()));
        }

        Some(identity)
    }
}

/// Normalizes IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`) to plain IPv4.
#[must_use]
pub fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        IpAddr::V4(v4) => IpAddr::V4(v4),
    }
}

/// Extracts a stable `(app_id, app_name)` pair from an executable path, collapsing macOS
/// `.app` helper bundles back into their enclosing application.
#[must_use]
pub fn normalize_process_identity(exe_path: &str) -> (String, String) {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return (UNKNOWN_CLIENT_APP_ID.to_string(), "Unknown".to_string());
    }

    if let Some((bundle_root, bundle_stem)) = find_outermost_app_bundle(trimmed) {
        let collapsed_stem = collapse_helper_suffix(bundle_stem);
        let plist_path = Path::new(bundle_root).join("Contents").join("Info.plist");
        if let Ok(plist_text) = std::fs::read_to_string(&plist_path) {
            if let Some((bundle_id, display_name)) = parse_xml_info_plist(&plist_text) {
                let name = display_name.unwrap_or_else(|| collapsed_stem.to_string());
                return (bundle_id, name);
            }
        }
        let clean_name = map_friendly_app_name(collapsed_stem);
        let id = format!("app:{}", clean_name.to_ascii_lowercase());
        return (id, clean_name);
    }

    let file_name = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    let without_exe = strip_exe_suffix(file_name);
    let collapsed = collapse_helper_suffix(without_exe);
    let friendly = map_friendly_app_name(collapsed);
    let canonical = collapsed.to_ascii_lowercase();
    (format!("exe:{canonical}"), friendly)
}

fn find_outermost_app_bundle(path: &str) -> Option<(&str, &str)> {
    let idx = path.find(".app/")?;
    let bundle_root = &path[..idx + 4];
    let dir_name = bundle_root.rsplit('/').next()?;
    let stem = dir_name.strip_suffix(".app")?;
    if stem.is_empty() {
        return None;
    }
    Some((bundle_root, stem))
}

fn strip_exe_suffix(name: &str) -> &str {
    if let Some(stripped) = name.strip_suffix(".exe") {
        stripped
    } else if let Some(stripped) = name.strip_suffix(".EXE") {
        stripped
    } else {
        name
    }
}

fn collapse_helper_suffix(name: &str) -> &str {
    let trimmed = name.trim();
    for marker in [" Helper (", " Helper", "-helper", "_helper"] {
        if let Some(idx) = trimmed.find(marker) {
            let prefix = trimmed[..idx].trim();
            if !prefix.is_empty() {
                return prefix;
            }
        }
    }
    trimmed
}

fn map_friendly_app_name(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "chrome" | "google-chrome" | "chromium" => Some("Google Chrome"),
        "msedge" | "microsoft-edge" | "microsoft edge" => Some("Microsoft Edge"),
        "firefox" => Some("Firefox"),
        "safari" => Some("Safari"),
        "arc" => Some("Arc"),
        "brave" | "brave browser" => Some("Brave"),
        "code" | "vscode" => Some("VS Code"),
        "cursor" => Some("Cursor"),
        "postman" => Some("Postman"),
        "insomnia" => Some("Insomnia"),
        "simmock-desktop" | "simmock" => Some("SimMock"),
        "curl" => Some("curl"),
        "wget" => Some("wget"),
        "node" | "nodejs" => Some("Node.js"),
        "python" | "python3" => Some("Python"),
        "wechat" | "weixin" => Some("WeChat"),
        "iterm2" | "iterm" => Some("iTerm2"),
        "terminal" => Some("Terminal"),
        "windowsterminal" => Some("Windows Terminal"),
        "powershell" | "pwsh" => Some("PowerShell"),
        _ => None,
    };
    mapped.map_or_else(|| raw.trim().to_string(), str::to_string)
}

/// Lightweight XML plist parser extracting `CFBundleIdentifier` and display name without dependencies.
fn parse_xml_info_plist(content: &str) -> Option<(String, Option<String>)> {
    let bundle_id = extract_plist_string(content, "CFBundleIdentifier")?;
    let display = extract_plist_string(content, "CFBundleDisplayName")
        .or_else(|| extract_plist_string(content, "CFBundleName"));
    Some((bundle_id, display))
}

fn extract_plist_string(content: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let start = content.find(&needle)? + needle.len();
    let rest = &content[start..];
    let str_open = rest.find("<string>")? + "<string>".len();
    let after_open = &rest[str_open..];
    let str_close = after_open.find("</string>")?;
    let val = after_open[..str_close].trim();
    if val.is_empty() {
        None
    } else {
        Some(val.to_string())
    }
}

/// Parses macOS `netstat -anv -p tcp` output into `(client_port, proxy_port) -> pid`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn parse_macos_netstat_anv(content: &str, proxy_port: u16) -> HashMap<(u16, u16), u32> {
    let mut out = HashMap::new();
    for line in content.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 11 {
            continue;
        }
        if !fields[0].starts_with("tcp") {
            continue;
        }
        let state = fields[5];
        if state.eq_ignore_ascii_case("LISTEN") || state.eq_ignore_ascii_case("CLOSED") {
            continue;
        }
        let Some(lport) = parse_macos_dot_port(fields[3]) else {
            continue;
        };
        let Some(fport) = parse_macos_dot_port(fields[4]) else {
            continue;
        };
        if fport != proxy_port || lport == 0 {
            continue;
        }
        let Some(pid) = parse_macos_netstat_pid(&fields) else {
            continue;
        };
        out.insert((lport, fport), pid);
    }
    out
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_macos_dot_port(addr: &str) -> Option<u16> {
    let (_, port_str) = addr.rsplit_once('.')?;
    port_str.parse::<u16>().ok()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_macos_netstat_pid(fields: &[&str]) -> Option<u32> {
    // Modern macOS formats the column as `<process_name>:<pid>` (process name may contain spaces,
    // e.g. `Google Chrome He:755`), while older releases emit a bare numeric `<pid>` at index 10.
    for &tok in fields.iter().skip(10) {
        if let Some((_, pid_str)) = tok.rsplit_once(':') {
            if let Ok(pid) = pid_str.parse::<u32>() {
                if pid > 0 {
                    return Some(pid);
                }
            }
        }
    }
    fields
        .get(10)
        .and_then(|tok| tok.parse::<u32>().ok())
        .filter(|&pid| pid > 0)
}

/// Parses Windows `netstat -ano -p tcp` output into `(client_port, proxy_port) -> pid`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn parse_windows_netstat_ano(
    content: &str,
    proxy_port: u16,
) -> HashMap<(u16, u16), u32> {
    let mut out = HashMap::new();
    for line in content.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 5 {
            continue;
        }
        if !fields[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if fields[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Some(lport) = fields[1].rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok()) else {
            continue;
        };
        let Some(fport) = fields[2].rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok()) else {
            continue;
        };
        if fport != proxy_port || lport == 0 {
            continue;
        }
        if let Ok(pid) = fields[4].parse::<u32>() {
            if pid > 0 {
                out.insert((lport, fport), pid);
            }
        }
    }
    out
}

/// Parses the first CSV field from `tasklist /FI "PID eq <pid>" /FO CSV /NH`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn parse_windows_tasklist_image(output: &str) -> Option<String> {
    let line = output.lines().find(|l| !l.trim().is_empty())?.trim();
    if let Some(rest) = line.strip_prefix('"') {
        let (image, _) = rest.split_once('"')?;
        let trimmed = image.trim();
        if !trimmed.is_empty() && !trimmed.starts_with("INFO:") {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Parses Linux `/proc/net/tcp` or `/proc/net/tcp6` text to locate the socket inode matching
/// `(client_ip, client_port) -> (_, proxy_port)` (client perspective).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_proc_net_tcp_inode(
    content: &str,
    client_ip: IpAddr,
    client_port: u16,
    proxy_port: u16,
) -> Option<u64> {
    let target_ip = normalize_ip(client_ip);
    for line in content.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 {
            continue;
        }
        let Some((local_ip, local_port)) = parse_proc_hex_addr(fields[1]) else {
            continue;
        };
        let Some((_remote_ip, remote_port)) = parse_proc_hex_addr(fields[2]) else {
            continue;
        };
        if remote_port != proxy_port || local_port != client_port {
            continue;
        }
        if normalize_ip(local_ip) != target_ip && !local_ip.is_unspecified() {
            continue;
        }
        if let Ok(inode) = fields[9].parse::<u64>() {
            if inode > 0 {
                return Some(inode);
            }
        }
    }
    None
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_hex_addr(token: &str) -> Option<(IpAddr, u16)> {
    let (ip_hex, port_hex) = token.split_once(':')?;
    let port = u16::from_str_radix(port_hex, 16).ok()?;
    let ip = if ip_hex.len() == 8 {
        let raw = u32::from_str_radix(ip_hex, 16).ok()?;
        IpAddr::V4(std::net::Ipv4Addr::from(raw.to_ne_bytes()))
    } else if ip_hex.len() == 32 {
        let mut bytes = [0u8; 16];
        for i in 0..4 {
            let chunk = &ip_hex[i * 8..(i + 1) * 8];
            let word = u32::from_str_radix(chunk, 16).ok()?;
            bytes[i * 4..(i + 1) * 4].copy_from_slice(&word.to_ne_bytes());
        }
        IpAddr::V6(std::net::Ipv6Addr::from(bytes))
    } else {
        return None;
    };
    Some((ip, port))
}

#[cfg(target_os = "macos")]
fn snapshot_tcp_clients_to_port(proxy_port: u16) -> HashMap<(u16, u16), u32> {
    let Ok(output) = crate::process_util::background_std_command("netstat")
        .args(["-anv", "-p", "tcp"])
        .output()
    else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_macos_netstat_anv(&text, proxy_port)
}

#[cfg(target_os = "macos")]
fn lookup_process_exe_path(pid: u32) -> Option<String> {
    let output = crate::process_util::background_std_command("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

#[cfg(target_os = "linux")]
fn snapshot_tcp_clients_to_port(proxy_port: u16) -> HashMap<(u16, u16), u32> {
    let mut inodes = HashMap::<u64, (u16, u16)>::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(content) = std::fs::read_to_string(path) else {
            continue;
        };
        for line in content.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 10 {
                continue;
            }
            let Some((_local_ip, local_port)) = parse_proc_hex_addr(fields[1]) else {
                continue;
            };
            let Some((_remote_ip, remote_port)) = parse_proc_hex_addr(fields[2]) else {
                continue;
            };
            if remote_port != proxy_port || local_port == 0 {
                continue;
            }
            if let Ok(inode) = fields[9].parse::<u64>() {
                if inode > 0 {
                    inodes.insert(inode, (local_port, remote_port));
                }
            }
        }
    }

    let mut result = HashMap::new();
    if inodes.is_empty() {
        return result;
    }
    let Ok(proc_dir) = std::fs::read_dir("/proc") else {
        return result;
    };
    for entry in proc_dir.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(fd_dir) = std::fs::read_dir(entry.path().join("fd")) else {
            continue;
        };
        for fd_entry in fd_dir.flatten() {
            let Ok(link) = std::fs::read_link(fd_entry.path()) else {
                continue;
            };
            let text = link.to_string_lossy();
            let Some(inner) = text.strip_prefix("socket:[").and_then(|s| s.strip_suffix(']')) else {
                continue;
            };
            let Ok(inode) = inner.parse::<u64>() else {
                continue;
            };
            if let Some(&key) = inodes.get(&inode) {
                result.insert(key, pid);
            }
        }
    }
    result
}

#[cfg(target_os = "linux")]
fn lookup_process_exe_path(pid: u32) -> Option<String> {
    if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        let text = path.to_string_lossy().trim().to_string();
        if !text.is_empty() {
            return Some(text);
        }
    }
    std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(target_os = "windows")]
fn snapshot_tcp_clients_to_port(proxy_port: u16) -> HashMap<(u16, u16), u32> {
    let Ok(output) = crate::process_util::background_std_command("netstat")
        .args(["-ano", "-p", "tcp"])
        .output()
    else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_windows_netstat_ano(&text, proxy_port)
}

#[cfg(target_os = "windows")]
fn lookup_process_exe_path(pid: u32) -> Option<String> {
    let output = crate::process_util::background_std_command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_windows_tasklist_image(&text)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn snapshot_tcp_clients_to_port(_proxy_port: u16) -> HashMap<(u16, u16), u32> {
    HashMap::new()
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn lookup_process_exe_path(_pid: u32) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn normalize_process_identity_collapses_macos_helpers_and_exes() {
        let (chrome_id, chrome_name) = normalize_process_identity(
            "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/130/Helpers/Google Chrome Helper (Network).app/Contents/MacOS/Google Chrome Helper",
        );
        assert!(chrome_id.to_ascii_lowercase().contains("chrome"), "unexpected id: {chrome_id}");
        assert_eq!(chrome_name, "Google Chrome");

        let (cursor_id, cursor_name) = normalize_process_identity(
            "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper",
        );
        assert!(cursor_id.to_ascii_lowercase().contains("cursor"), "unexpected id: {cursor_id}");
        assert_eq!(cursor_name, "Cursor");

        let (win_id, win_name) =
            normalize_process_identity(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe");
        assert_eq!(win_id, "exe:msedge");
        assert_eq!(win_name, "Microsoft Edge");

        let (curl_id, curl_name) = normalize_process_identity("/usr/bin/curl");
        assert_eq!(curl_id, "exe:curl");
        assert_eq!(curl_name, "curl");
    }

    #[test]
    fn parse_xml_info_plist_extracts_identifier_and_display_name() {
        let xml = r#"
        <?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict>
            <key>CFBundleIdentifier</key>
            <string>com.google.Chrome</string>
            <key>CFBundleDisplayName</key>
            <string>Google Chrome</string>
        </dict></plist>
        "#;
        let parsed = parse_xml_info_plist(xml).unwrap();
        assert_eq!(parsed.0, "com.google.Chrome");
        assert_eq!(parsed.1.as_deref(), Some("Google Chrome"));
    }

    #[test]
    fn parse_macos_netstat_anv_handles_spaces_ipv6_and_numeric_pid() {
        let sample = "\
Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)     rxbytes txbytes rhiwat shiwat process:pid state
tcp4       0      0  127.0.0.1.61568        127.0.0.1.8888         ESTABLISHED 0       0       408300 146988 Python:48720 00002
tcp4       0      0  127.0.0.1.61570        127.0.0.1.8888         ESTABLISHED 6252    5356    131072 132396 Google Chrome He:755 00102
tcp4       0      0  127.0.0.1.8888         127.0.0.1.61570        ESTABLISHED 0       0       131072 132396 simmock:999 00102
tcp6       0      0  ::1.61578              ::1.8888               ESTABLISHED 100     200     131072 131200 curl:4321 00102
tcp4       0      0  127.0.0.1.61599        127.0.0.1.8888         ESTABLISHED 0       0       131072 131200 12345 00102
tcp4       0      0  127.0.0.1.8888         *.*                    LISTEN      0       0       131072 131072 simmock:999 00100
";
        let map = parse_macos_netstat_anv(sample, 8888);
        assert_eq!(map.get(&(61568, 8888)), Some(&48720));
        assert_eq!(map.get(&(61570, 8888)), Some(&755));
        assert_eq!(map.get(&(61578, 8888)), Some(&4321));
        assert_eq!(map.get(&(61599, 8888)), Some(&12345));
        assert!(!map.contains_key(&(8888, 61570)));
    }

    #[test]
    fn parse_windows_netstat_and_tasklist_helpers() {
        let netstat = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:8888         0.0.0.0:0              LISTENING       100
  TCP    127.0.0.1:51234        127.0.0.1:8888         ESTABLISHED     4567
  TCP    [::1]:52345            [::1]:8888             ESTABLISHED     8901
";
        let map = parse_windows_netstat_ano(netstat, 8888);
        assert_eq!(map.get(&(51234, 8888)), Some(&4567));
        assert_eq!(map.get(&(52345, 8888)), Some(&8901));
        assert_eq!(map.len(), 2);

        assert_eq!(
            parse_windows_tasklist_image("\"chrome.exe\",\"4567\",\"Console\",\"1\",\"120,000 K\""),
            Some("chrome.exe".to_string())
        );
        assert_eq!(
            parse_windows_tasklist_image("INFO: No tasks are running which match the specified criteria."),
            None
        );
    }

    #[test]
    fn parse_proc_net_tcp_inode_matches_ipv4_and_ipv6_client_tuples() {
        let v4 = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:22B8 0100007F:C350 01 00000000:00000000 00:00000000 00000000   501        0 11111
   1: 0100007F:C350 0100007F:22B8 01 00000000:00000000 00:00000000 00000000   501        0 98765
";
        assert_eq!(
            parse_proc_net_tcp_inode(v4, IpAddr::V4(Ipv4Addr::LOCALHOST), 50000, 8888),
            Some(98765)
        );
        assert_eq!(
            parse_proc_net_tcp_inode(v4, IpAddr::V4(Ipv4Addr::LOCALHOST), 8888, 50000),
            Some(11111)
        );

        let v6 = "\
  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:D431 00000000000000000000000001000000:22B8 01 00000000:00000000 00:00000000 00000000   501        0 55555
";
        assert_eq!(
            parse_proc_net_tcp_inode(v6, IpAddr::V6(Ipv6Addr::LOCALHOST), 54321, 8888),
            Some(55555)
        );
    }

    #[test]
    fn normalize_ip_unwraps_ipv4_mapped_ipv6() {
        let mapped = IpAddr::V6(Ipv4Addr::LOCALHOST.to_ipv6_mapped());
        assert_eq!(normalize_ip(mapped), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_live_loopback_resolves_current_process_pid() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let client_fut = tokio::net::TcpStream::connect(proxy_addr);
        let accept_fut = listener.accept();
        let (client_res, accept_res) = tokio::join!(client_fut, accept_fut);
        let _client = client_res.unwrap();
        let (_server_stream, client_addr) = accept_res.unwrap();

        let resolver = Arc::new(ClientAppResolver::new());
        let handle = resolver.resolve_connection_async(client_addr, proxy_addr, true);
        let info = handle.get().await;
        assert_eq!(info.kind, ClientAppKind::LocalApp, "got: {info:?}");
        assert_eq!(info.pid, Some(std::process::id()), "got: {info:?}");
        assert!(info.app_id.is_some());
        assert!(info.app_name.is_some());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_concurrent_burst_resolves_all_connections_to_current_process() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let resolver = Arc::new(ClientAppResolver::new());
        let mut clients = Vec::new();
        let mut servers = Vec::new();
        let mut handles = Vec::new();

        for _ in 0..8 {
            let client_fut = tokio::net::TcpStream::connect(proxy_addr);
            let accept_fut = listener.accept();
            let (client_res, accept_res) = tokio::join!(client_fut, accept_fut);
            let client = client_res.unwrap();
            let (server_stream, client_addr) = accept_res.unwrap();
            clients.push(client);
            servers.push(server_stream);
            handles.push(resolver.resolve_connection_async(client_addr, proxy_addr, true));
        }

        let my_pid = std::process::id();
        for (idx, handle) in handles.into_iter().enumerate() {
            let info = handle.get().await;
            assert_eq!(info.kind, ClientAppKind::LocalApp, "conn {idx}: {info:?}");
            assert_eq!(info.pid, Some(my_pid), "conn {idx}: {info:?}");
            assert!(info.app_id.is_some(), "conn {idx}: {info:?}");
            assert!(info.app_name.is_some(), "conn {idx}: {info:?}");
        }
        drop(servers);
        drop(clients);
    }
}
