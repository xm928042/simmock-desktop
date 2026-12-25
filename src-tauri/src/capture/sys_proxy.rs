//! Safe-Rust OS system proxy controller with pre-takeover snapshotting, upstream proxy
//! chain detection (for Clash / corporate proxies), and mockable backend abstraction.

use serde::{Deserialize, Serialize};

use crate::error::DesktopHostError;

/// Snapshot of a single OS network service or proxy scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkServiceProxyState {
    pub name: String,
    pub http_enabled: bool,
    pub http_host: String,
    pub http_port: u16,
    pub https_enabled: bool,
    pub https_host: String,
    pub https_port: u16,
    pub bypass_domains: Vec<String>,
}

/// Complete serializable snapshot of the OS proxy configuration prior to takeover.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemProxyState {
    pub platform: String,
    pub services: Vec<NetworkServiceProxyState>,
    #[serde(default)]
    pub auto_config_url: Option<String>,
    #[serde(default)]
    pub raw_proxy_server: Option<String>,
    #[serde(default)]
    pub raw_proxy_override: Option<String>,
    #[serde(default)]
    pub linux_mode: Option<String>,
    #[serde(default)]
    pub linux_ignore_hosts: Option<String>,
}

/// Abstract OS proxy adapter (mocked in unit tests to never touch developer networking).
pub trait OsProxyBackend: Send + Sync {
    /// Captures the current OS proxy state across active network services / scopes.
    fn snapshot_current(&self) -> Result<SystemProxyState, DesktopHostError>;

    /// Points OS HTTP/HTTPS proxy settings to `bind_host:port` with `bypass_domains`.
    fn apply_proxy(
        &self,
        snapshot: &SystemProxyState,
        bind_host: &str,
        port: u16,
        bypass_domains: &[String],
    ) -> Result<(), DesktopHostError>;

    /// Restores the OS proxy configuration captured in `snapshot`.
    fn restore_snapshot(&self, snapshot: &SystemProxyState) -> Result<(), DesktopHostError>;

    /// Detects whether a VPN/TUN primary interface (e.g. Clash `utun4`) overrides the OS HTTP proxy.
    fn detect_proxy_override_interface(&self, _expected_port: u16) -> Option<String> {
        None
    }
}

/// Extracts an existing non-self upstream HTTP proxy URL (e.g. Clash `:7890`) from a snapshot.
#[must_use]
pub fn extract_detected_upstream_proxy(
    snapshot: &SystemProxyState,
    own_port: u16,
) -> Option<String> {
    for svc in &snapshot.services {
        let candidate = if svc.https_enabled && !svc.https_host.trim().is_empty() && svc.https_port > 0 {
            Some((svc.https_host.trim(), svc.https_port))
        } else if svc.http_enabled && !svc.http_host.trim().is_empty() && svc.http_port > 0 {
            Some((svc.http_host.trim(), svc.http_port))
        } else {
            None
        };

        if let Some((host, port)) = candidate {
            let is_own = is_loopback_host(host) && port == own_port;
            if !is_own {
                let unbracketed = host.trim_matches(|c| c == '[' || c == ']');
                let host_fmt = if unbracketed.contains(':') {
                    format!("[{unbracketed}]")
                } else {
                    unbracketed.to_string()
                };
                return Some(format!("http://{host_fmt}:{port}"));
            }
        }
    }
    None
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    lower
        .parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback() || ip.is_unspecified())
        .unwrap_or(false)
}

/// Production safe-Rust OS proxy backend covering macOS, Windows, and Linux.
#[derive(Debug, Default, Clone)]
pub struct NativeOsProxyBackend;

impl OsProxyBackend for NativeOsProxyBackend {
    fn snapshot_current(&self) -> Result<SystemProxyState, DesktopHostError> {
        #[cfg(target_os = "macos")]
        {
            macos::snapshot_current()
        }
        #[cfg(target_os = "windows")]
        {
            windows::snapshot_current()
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            linux::snapshot_current()
        }
    }

    fn apply_proxy(
        &self,
        snapshot: &SystemProxyState,
        bind_host: &str,
        port: u16,
        bypass_domains: &[String],
    ) -> Result<(), DesktopHostError> {
        #[cfg(target_os = "macos")]
        {
            macos::apply_proxy(snapshot, bind_host, port, bypass_domains)
        }
        #[cfg(target_os = "windows")]
        {
            windows::apply_proxy(snapshot, bind_host, port, bypass_domains)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            linux::apply_proxy(snapshot, bind_host, port, bypass_domains)
        }
    }

    fn restore_snapshot(&self, snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
        #[cfg(target_os = "macos")]
        {
            macos::restore_snapshot(snapshot)
        }
        #[cfg(target_os = "windows")]
        {
            windows::restore_snapshot(snapshot)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            linux::restore_snapshot(snapshot)
        }
    }

    fn detect_proxy_override_interface(&self, expected_port: u16) -> Option<String> {
        #[cfg(target_os = "macos")]
        {
            macos::detect_proxy_override_interface(expected_port)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = expected_port;
            None
        }
    }
}

/// Parses macOS `scutil` output for `State:/Network/Global/IPv4` and `State:/Network/Global/Proxies`.
/// Returns `Some(interface)` when a VPN/TUN interface (`utun*`/`ppp*`/`ipsec*`/`tun*`) is primary
/// and the top-level global proxy dictionary (outside `__SCOPED__`) does not enable `expected_port`.
#[cfg(any(target_os = "macos", test))]
#[must_use]
pub fn parse_macos_scutil_proxy_override(
    ipv4_out: &str,
    proxies_out: &str,
    expected_port: u16,
) -> Option<String> {
    let mut primary_iface = None::<String>;
    for line in ipv4_out.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("PrimaryInterface :") {
            let iface = rest.trim();
            if !iface.is_empty() {
                primary_iface = Some(iface.to_string());
                break;
            }
        }
    }
    let iface = primary_iface?;
    let lower = iface.to_ascii_lowercase();
    let is_tunnel = lower.starts_with("utun")
        || lower.starts_with("ppp")
        || lower.starts_with("ipsec")
        || lower.starts_with("tun");
    if !is_tunnel {
        return None;
    }

    let mut depth: usize = 0;
    let mut top_http_enabled = false;
    let mut top_http_port: Option<u16> = None;
    for line in proxies_out.lines() {
        let trimmed = line.trim();
        if depth == 1 {
            if let Some(val) = trimmed.strip_prefix("HTTPEnable :") {
                top_http_enabled = val.trim() == "1";
            } else if let Some(val) = trimmed.strip_prefix("HTTPPort :") {
                top_http_port = val.trim().parse::<u16>().ok();
            }
        }
        for ch in trimmed.chars() {
            if ch == '{' {
                depth = depth.saturating_add(1);
            } else if ch == '}' {
                depth = depth.saturating_sub(1);
            }
        }
    }

    if top_http_enabled && top_http_port == Some(expected_port) {
        return None;
    }
    Some(iface)
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_networksetup_services(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .skip_while(|line| line.contains("asterisk"))
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('*') && !line.contains("asterisk"))
        .map(str::to_string)
        .collect()
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_networksetup_proxy_info(stdout: &str) -> (bool, String, u16) {
    let mut enabled = false;
    let mut server = String::new();
    let mut port = 0u16;
    for line in stdout.lines() {
        if let Some(val) = line.strip_prefix("Enabled:") {
            enabled = val.trim().eq_ignore_ascii_case("Yes");
        } else if let Some(val) = line.strip_prefix("Server:") {
            server = val.trim().to_string();
        } else if let Some(val) = line.strip_prefix("Port:") {
            port = val.trim().parse::<u16>().unwrap_or(0);
        }
    }
    (enabled, server, port)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        parse_networksetup_proxy_info, parse_networksetup_services, NetworkServiceProxyState,
        SystemProxyState,
    };
    use crate::error::DesktopHostError;
    use crate::process_util::background_std_command;

    fn run_networksetup(args: &[&str]) -> Result<String, DesktopHostError> {
        let out = background_std_command("networksetup")
            .args(args)
            .output()
            .map_err(|err| {
            DesktopHostError::new(
                "capture.sys_proxy_failed",
                format!("调用 macOS networksetup 失败：{err}"),
                format!("Failed to invoke macOS networksetup: {err}"),
            )
        })?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(DesktopHostError::new(
                "capture.sys_proxy_failed",
                format!("macOS 系统代理命令失败：{stderr}"),
                format!("macOS system proxy command failed: {stderr}"),
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    pub fn snapshot_current() -> Result<SystemProxyState, DesktopHostError> {
        let raw_services = run_networksetup(&["-listallnetworkservices"])?;
        let names = parse_networksetup_services(&raw_services);
        let mut services = Vec::with_capacity(names.len());

        for name in names {
            let web_out = run_networksetup(&["-getwebproxy", &name]).unwrap_or_default();
            let secure_out = run_networksetup(&["-getsecurewebproxy", &name]).unwrap_or_default();
            let bypass_out = run_networksetup(&["-getproxybypassdomains", &name]).unwrap_or_default();
            let (http_enabled, http_host, http_port) = parse_networksetup_proxy_info(&web_out);
            let (https_enabled, https_host, https_port) = parse_networksetup_proxy_info(&secure_out);
            let bypass_domains: Vec<String> = bypass_out
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty() && !l.contains("There aren't any bypass domains"))
                .map(str::to_string)
                .collect();

            services.push(NetworkServiceProxyState {
                name,
                http_enabled,
                http_host,
                http_port,
                https_enabled,
                https_host,
                https_port,
                bypass_domains,
            });
        }

        Ok(SystemProxyState {
            platform: "macos".to_string(),
            services,
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        })
    }

    pub fn apply_proxy(
        snapshot: &SystemProxyState,
        bind_host: &str,
        port: u16,
        bypass_domains: &[String],
    ) -> Result<(), DesktopHostError> {
        if snapshot.services.is_empty() {
            return Err(DesktopHostError::new(
                "capture.sys_proxy_failed",
                "未检测到可用的 macOS 网络服务",
                "No enabled macOS network services found",
            ));
        }
        let port_str = port.to_string();
        let mut applied: Vec<&NetworkServiceProxyState> = Vec::with_capacity(snapshot.services.len());
        for svc in &snapshot.services {
            let mut args: Vec<&str> = vec!["-setproxybypassdomains", &svc.name];
            if bypass_domains.is_empty() {
                args.push("Empty");
            } else {
                for d in bypass_domains {
                    args.push(d.as_str());
                }
            }
            let res = run_networksetup(&["-setwebproxy", &svc.name, bind_host, &port_str])
                .and_then(|_| run_networksetup(&["-setsecurewebproxy", &svc.name, bind_host, &port_str]))
                .and_then(|_| run_networksetup(&["-setwebproxystate", &svc.name, "on"]))
                .and_then(|_| run_networksetup(&["-setsecurewebproxystate", &svc.name, "on"]))
                .and_then(|_| run_networksetup(&args));
            applied.push(svc);
            if let Err(err) = res {
                let partial = SystemProxyState {
                    platform: snapshot.platform.clone(),
                    services: applied.into_iter().cloned().collect(),
                    auto_config_url: snapshot.auto_config_url.clone(),
                    raw_proxy_server: None,
                    raw_proxy_override: None,
                    linux_mode: None,
                    linux_ignore_hosts: None,
                };
                let _ = restore_snapshot(&partial);
                return Err(err);
            }
        }
        Ok(())
    }

    pub fn restore_snapshot(snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
        let mut first_err: Option<DesktopHostError> = None;
        for svc in &snapshot.services {
            if svc.http_enabled && !svc.http_host.is_empty() && svc.http_port > 0 {
                let p = svc.http_port.to_string();
                let _ = run_networksetup(&["-setwebproxy", &svc.name, &svc.http_host, &p]);
                if let Err(err) = run_networksetup(&["-setwebproxystate", &svc.name, "on"]) {
                    first_err.get_or_insert(err);
                }
            } else if let Err(err) = run_networksetup(&["-setwebproxystate", &svc.name, "off"]) {
                first_err.get_or_insert(err);
            }

            if svc.https_enabled && !svc.https_host.is_empty() && svc.https_port > 0 {
                let p = svc.https_port.to_string();
                let _ = run_networksetup(&["-setsecurewebproxy", &svc.name, &svc.https_host, &p]);
                if let Err(err) = run_networksetup(&["-setsecurewebproxystate", &svc.name, "on"]) {
                    first_err.get_or_insert(err);
                }
            } else if let Err(err) = run_networksetup(&["-setsecurewebproxystate", &svc.name, "off"]) {
                first_err.get_or_insert(err);
            }

            let mut bypass_args: Vec<&str> = vec!["-setproxybypassdomains", &svc.name];
            if svc.bypass_domains.is_empty() {
                bypass_args.push("Empty");
            } else {
                for d in &svc.bypass_domains {
                    bypass_args.push(d.as_str());
                }
            }
            let _ = run_networksetup(&bypass_args);
        }

        if let Some(err) = first_err {
            return Err(err);
        }
        Ok(())
    }

    pub fn detect_proxy_override_interface(expected_port: u16) -> Option<String> {
        use std::io::Write;
        use std::process::Stdio;
        let mut child = background_std_command("scutil")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(b"show State:/Network/Global/IPv4\nshow State:/Network/Global/Proxies\n");
        }
        let output = child.wait_with_output().ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        super::parse_macos_scutil_proxy_override(&text, &text, expected_port)
    }
}

/// Builds the Windows `ProxyOverride` registry value; appends `<local>` only when loopback
/// entries remain in `bypass_domains` (so `capture_loopback` cleanly captures localhost/127.0.0.1).
#[cfg(any(target_os = "windows", test))]
#[must_use]
pub fn build_windows_proxy_override(bypass_domains: &[String]) -> String {
    let mut override_list: Vec<String> = bypass_domains.to_vec();
    let has_loopback = bypass_domains.iter().any(|entry| {
        let norm = entry.trim().to_ascii_lowercase();
        matches!(norm.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
    });
    if has_loopback && !override_list.iter().any(|e| e.eq_ignore_ascii_case("<local>")) {
        override_list.push("<local>".to_string());
    }
    override_list.join(";")
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{NetworkServiceProxyState, SystemProxyState};
    use crate::error::DesktopHostError;
    use crate::process_util::background_std_command;

    const REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

    fn reg_query_value(name: &str) -> Option<String> {
        let out = background_std_command("reg")
            .args(["query", REG_KEY, "/v", name])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with(name) {
                let parts: Vec<&str> = trimmed.split_whitespace().collect();
                if parts.len() >= 3 {
                    return Some(parts[2..].join(" "));
                }
            }
        }
        None
    }

    fn parse_proxy_server(raw: &str) -> (String, u16) {
        let target = raw
            .split(';')
            .find(|part| part.to_ascii_lowercase().starts_with("https="))
            .or_else(|| raw.split(';').next())
            .unwrap_or("");
        let stripped = target
            .split_once('=')
            .map(|(_, v)| v)
            .unwrap_or(target)
            .trim();
        if let Some((h, p)) = stripped.rsplit_once(':') {
            return (h.to_string(), p.parse::<u16>().unwrap_or(0));
        }
        (stripped.to_string(), 0)
    }

    fn notify_wininet_refresh() {
        let ps = r#"
$sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);'
$t = Add-Type -MemberDefinition $sig -Name 'WinInetRefresher' -Namespace 'SimMock' -PassThru
$null = $t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
$null = $t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
"#;
        let _ = background_std_command("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                ps,
            ])
            .output();
    }

    pub fn snapshot_current() -> Result<SystemProxyState, DesktopHostError> {
        let enabled = reg_query_value("ProxyEnable")
            .map(|v| v.ends_with("1"))
            .unwrap_or(false);
        let raw_proxy_server = reg_query_value("ProxyServer");
        let (host, port) = raw_proxy_server
            .as_deref()
            .map(parse_proxy_server)
            .unwrap_or_default();
        let raw_proxy_override = reg_query_value("ProxyOverride");
        let bypass_domains = raw_proxy_override
            .as_deref()
            .map(|raw| {
                raw.split(';')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let auto_config_url = reg_query_value("AutoConfigURL");

        Ok(SystemProxyState {
            platform: "windows".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "internet_settings".to_string(),
                http_enabled: enabled,
                http_host: host.clone(),
                http_port: port,
                https_enabled: enabled,
                https_host: host,
                https_port: port,
                bypass_domains,
            }],
            auto_config_url,
            raw_proxy_server,
            raw_proxy_override,
            linux_mode: None,
            linux_ignore_hosts: None,
        })
    }

    pub fn apply_proxy(
        _snapshot: &SystemProxyState,
        bind_host: &str,
        port: u16,
        bypass_domains: &[String],
    ) -> Result<(), DesktopHostError> {
        let addr = format!("{bind_host}:{port}");
        let override_str = super::build_windows_proxy_override(bypass_domains);

        for args in [
            vec!["add", REG_KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"],
            vec!["add", REG_KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", &addr, "/f"],
            vec!["add", REG_KEY, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", &override_str, "/f"],
        ] {
            let out = background_std_command("reg").args(args).output().map_err(|err| {
                DesktopHostError::new(
                    "capture.sys_proxy_failed",
                    format!("修改 Windows 注册表代理设置失败：{err}"),
                    format!("Failed to update Windows proxy registry settings: {err}"),
                )
            })?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(DesktopHostError::new(
                    "capture.sys_proxy_failed",
                    format!("Windows 代理设置失败：{stderr}"),
                    format!("Windows proxy update failed: {stderr}"),
                ));
            }
        }
        let _ = background_std_command("reg")
            .args(["delete", REG_KEY, "/v", "AutoConfigURL", "/f"])
            .output();
        notify_wininet_refresh();
        Ok(())
    }

    pub fn restore_snapshot(snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
        let mut first_err: Option<DesktopHostError> = None;
        if let Some(svc) = snapshot.services.first() {
            let enable_val = if svc.http_enabled || svc.https_enabled { "1" } else { "0" };
            match background_std_command("reg")
                .args(["add", REG_KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", enable_val, "/f"])
                .output()
            {
                Ok(out) if out.status.success() => {}
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    first_err.get_or_insert_with(|| DesktopHostError::new(
                        "capture.sys_proxy_failed",
                        format!("还原 Windows ProxyEnable 失败：{stderr}"),
                        format!("Failed to restore Windows ProxyEnable: {stderr}"),
                    ));
                }
                Err(err) => {
                    first_err.get_or_insert_with(|| DesktopHostError::new(
                        "capture.sys_proxy_failed",
                        format!("还原 Windows ProxyEnable 失败：{err}"),
                        format!("Failed to restore Windows ProxyEnable: {err}"),
                    ));
                }
            }
            if let Some(raw_srv) = snapshot.raw_proxy_server.as_deref() {
                let _ = background_std_command("reg")
                    .args(["add", REG_KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", raw_srv, "/f"])
                    .output();
            } else if !svc.http_host.is_empty() && svc.http_port > 0 {
                let addr = format!("{}:{}", svc.http_host, svc.http_port);
                let _ = background_std_command("reg")
                    .args(["add", REG_KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", &addr, "/f"])
                    .output();
            } else {
                let _ = background_std_command("reg")
                    .args(["delete", REG_KEY, "/v", "ProxyServer", "/f"])
                    .output();
            }
            if let Some(raw_ovr) = snapshot.raw_proxy_override.as_deref() {
                let _ = background_std_command("reg")
                    .args(["add", REG_KEY, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", raw_ovr, "/f"])
                    .output();
            } else if !svc.bypass_domains.is_empty() {
                let joined = svc.bypass_domains.join(";");
                let _ = background_std_command("reg")
                    .args(["add", REG_KEY, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", &joined, "/f"])
                    .output();
            } else {
                let _ = background_std_command("reg")
                    .args(["delete", REG_KEY, "/v", "ProxyOverride", "/f"])
                    .output();
            }
        }
        if let Some(pac) = &snapshot.auto_config_url {
            let _ = background_std_command("reg")
                .args(["add", REG_KEY, "/v", "AutoConfigURL", "/t", "REG_SZ", "/d", pac, "/f"])
                .output();
        } else {
            let _ = background_std_command("reg")
                .args(["delete", REG_KEY, "/v", "AutoConfigURL", "/f"])
                .output();
        }
        notify_wininet_refresh();
        if let Some(err) = first_err {
            return Err(err);
        }
        Ok(())
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
mod linux {
    use super::{NetworkServiceProxyState, SystemProxyState};
    use crate::error::DesktopHostError;
    use crate::process_util::background_std_command;

    fn gsettings_get(schema: &str, key: &str) -> Option<String> {
        let out = background_std_command("gsettings")
            .args(["get", schema, key])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&out.stdout).trim().trim_matches('\'').to_string())
    }

    fn gsettings_set(schema: &str, key: &str, value: &str) -> Result<(), DesktopHostError> {
        let out = background_std_command("gsettings")
            .args(["set", schema, key, value])
            .output()
            .map_err(|err| {
                DesktopHostError::new(
                    "capture.sys_proxy_unsupported",
                    format!("当前 Linux 环境不支持 gsettings 自动接管，请手动配置 HTTP_PROXY / HTTPS_PROXY：{err}"),
                    format!("Automatic gsettings proxy control is unavailable on this Linux environment; configure HTTP_PROXY / HTTPS_PROXY manually: {err}"),
                )
            })?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(DesktopHostError::new(
                "capture.sys_proxy_failed",
                format!("gsettings 修改系统代理失败：{stderr}"),
                format!("gsettings proxy update failed: {stderr}"),
            ));
        }
        Ok(())
    }

    pub fn snapshot_current() -> Result<SystemProxyState, DesktopHostError> {
        let mode = gsettings_get("org.gnome.system.proxy", "mode")
            .ok_or_else(|| {
                DesktopHostError::new(
                    "capture.sys_proxy_unsupported",
                    "未检测到 GNOME gsettings，请手动设置环境变量 HTTP_PROXY / HTTPS_PROXY",
                    "GNOME gsettings not detected; please set HTTP_PROXY / HTTPS_PROXY manually",
                )
            })?;
        let enabled = mode == "manual";
        let http_host = gsettings_get("org.gnome.system.proxy.http", "host").unwrap_or_default();
        let http_port = gsettings_get("org.gnome.system.proxy.http", "port")
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(0);
        let https_host = gsettings_get("org.gnome.system.proxy.https", "host").unwrap_or_default();
        let https_port = gsettings_get("org.gnome.system.proxy.https", "port")
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(0);
        let auto_config_url = gsettings_get("org.gnome.system.proxy", "autoconfig-url")
            .filter(|s| !s.is_empty());
        let linux_ignore_hosts = gsettings_get("org.gnome.system.proxy", "ignore-hosts");

        Ok(SystemProxyState {
            platform: "linux".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "gnome".to_string(),
                http_enabled: enabled,
                http_host,
                http_port,
                https_enabled: enabled,
                https_host,
                https_port,
                bypass_domains: Vec::new(),
            }],
            auto_config_url,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: Some(mode),
            linux_ignore_hosts,
        })
    }

    pub fn apply_proxy(
        _snapshot: &SystemProxyState,
        bind_host: &str,
        port: u16,
        bypass_domains: &[String],
    ) -> Result<(), DesktopHostError> {
        let port_str = port.to_string();
        gsettings_set("org.gnome.system.proxy.http", "host", bind_host)?;
        gsettings_set("org.gnome.system.proxy.http", "port", &port_str)?;
        gsettings_set("org.gnome.system.proxy.https", "host", bind_host)?;
        gsettings_set("org.gnome.system.proxy.https", "port", &port_str)?;
        let ignore_val = if bypass_domains.is_empty() {
            "@as []".to_string()
        } else {
            let formatted = bypass_domains
                .iter()
                .map(|d| {
                    let escaped = d.replace('\\', "\\\\").replace('\'', "\\'");
                    format!("'{escaped}'")
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("[{formatted}]")
        };
        gsettings_set("org.gnome.system.proxy", "ignore-hosts", &ignore_val)?;
        gsettings_set("org.gnome.system.proxy", "mode", "manual")?;
        Ok(())
    }

    pub fn restore_snapshot(snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
        let Some(svc) = snapshot.services.first() else {
            return Ok(());
        };
        if !svc.http_host.is_empty() && svc.http_port > 0 {
            let _ = gsettings_set("org.gnome.system.proxy.http", "host", &svc.http_host);
            let _ = gsettings_set(
                "org.gnome.system.proxy.http",
                "port",
                &svc.http_port.to_string(),
            );
        }
        if !svc.https_host.is_empty() && svc.https_port > 0 {
            let _ = gsettings_set("org.gnome.system.proxy.https", "host", &svc.https_host);
            let _ = gsettings_set(
                "org.gnome.system.proxy.https",
                "port",
                &svc.https_port.to_string(),
            );
        }
        if let Some(ignore_raw) = snapshot.linux_ignore_hosts.as_deref() {
            let _ = gsettings_set("org.gnome.system.proxy", "ignore-hosts", ignore_raw);
        }
        if let Some(pac) = snapshot.auto_config_url.as_deref() {
            let _ = gsettings_set("org.gnome.system.proxy", "autoconfig-url", pac);
        } else {
            let _ = gsettings_set("org.gnome.system.proxy", "autoconfig-url", "");
        }
        let restore_mode = snapshot
            .linux_mode
            .as_deref()
            .filter(|m| matches!(*m, "none" | "manual" | "auto"))
            .unwrap_or(if svc.http_enabled || svc.https_enabled {
                "manual"
            } else {
                "none"
            });
        gsettings_set("org.gnome.system.proxy", "mode", restore_mode)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_upstream_proxy_and_skips_own_capture_port() {
        let snapshot = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![
                NetworkServiceProxyState {
                    name: "Wi-Fi".to_string(),
                    http_enabled: true,
                    http_host: "127.0.0.1".to_string(),
                    http_port: 8888,
                    https_enabled: true,
                    https_host: "127.0.0.1".to_string(),
                    https_port: 8888,
                    bypass_domains: vec!["localhost".to_string()],
                },
                NetworkServiceProxyState {
                    name: "Ethernet".to_string(),
                    http_enabled: true,
                    http_host: "127.0.0.1".to_string(),
                    http_port: 7890,
                    https_enabled: true,
                    https_host: "127.0.0.1".to_string(),
                    https_port: 7890,
                    bypass_domains: vec![],
                },
            ],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        };
        assert_eq!(
            extract_detected_upstream_proxy(&snapshot, 8888),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(extract_detected_upstream_proxy(&snapshot, 7890), Some("http://127.0.0.1:8888".to_string()));
        let ipv6_snap = SystemProxyState {
            platform: "linux".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "gnome".to_string(),
                http_enabled: true,
                http_host: "::1".to_string(),
                http_port: 7890,
                https_enabled: true,
                https_host: "::1".to_string(),
                https_port: 7890,
                bypass_domains: vec![],
            }],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: Some("manual".to_string()),
            linux_ignore_hosts: None,
        };
        assert_eq!(
            extract_detected_upstream_proxy(&ipv6_snap, 8888),
            Some("http://[::1]:7890".to_string())
        );
        assert_eq!(extract_detected_upstream_proxy(&ipv6_snap, 7890), None);
    }

    #[test]
    fn parses_macos_networksetup_outputs() {
        let services_raw = "An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n*Thunderbolt Bridge\nUSB 10/100/1000 LAN\n";
        assert_eq!(
            parse_networksetup_services(services_raw),
            vec!["Wi-Fi".to_string(), "USB 10/100/1000 LAN".to_string()]
        );

        let info_raw = "Enabled: Yes\nServer: 127.0.0.1\nPort: 7890\nAuthenticated Proxy Enabled: 0\n";
        assert_eq!(
            parse_networksetup_proxy_info(info_raw),
            (true, "127.0.0.1".to_string(), 7890)
        );
    }

    #[test]
    fn mock_backend_tracks_takeover_rebind_and_restore() {
        use std::sync::{Arc, Mutex};

        struct FakeBackend {
            current: Arc<Mutex<SystemProxyState>>,
        }

        impl OsProxyBackend for FakeBackend {
            fn snapshot_current(&self) -> Result<SystemProxyState, DesktopHostError> {
                Ok(self.current.lock().unwrap().clone())
            }
            fn apply_proxy(
                &self,
                _snapshot: &SystemProxyState,
                bind_host: &str,
                port: u16,
                bypass: &[String],
            ) -> Result<(), DesktopHostError> {
                let mut cur = self.current.lock().unwrap();
                cur.services[0].http_enabled = true;
                cur.services[0].http_host = bind_host.to_string();
                cur.services[0].http_port = port;
                cur.services[0].https_enabled = true;
                cur.services[0].https_host = bind_host.to_string();
                cur.services[0].https_port = port;
                cur.services[0].bypass_domains = bypass.to_vec();
                Ok(())
            }
            fn restore_snapshot(&self, snapshot: &SystemProxyState) -> Result<(), DesktopHostError> {
                *self.current.lock().unwrap() = snapshot.clone();
                Ok(())
            }
        }

        let initial = SystemProxyState {
            platform: "macos".to_string(),
            services: vec![NetworkServiceProxyState {
                name: "Wi-Fi".to_string(),
                http_enabled: true,
                http_host: "127.0.0.1".to_string(),
                http_port: 7890,
                https_enabled: true,
                https_host: "127.0.0.1".to_string(),
                https_port: 7890,
                bypass_domains: vec!["*.local".to_string()],
            }],
            auto_config_url: None,
            raw_proxy_server: None,
            raw_proxy_override: None,
            linux_mode: None,
            linux_ignore_hosts: None,
        };
        let backend = FakeBackend {
            current: Arc::new(Mutex::new(initial.clone())),
        };
        let snap = backend.snapshot_current().unwrap();
        assert_eq!(
            extract_detected_upstream_proxy(&snap, 8888),
            Some("http://127.0.0.1:7890".to_string())
        );

        backend
            .apply_proxy(&snap, "127.0.0.1", 8888, &["localhost".to_string()])
            .unwrap();
        assert_eq!(backend.current.lock().unwrap().services[0].http_port, 8888);

        backend
            .apply_proxy(&snap, "127.0.0.1", 9888, &["localhost".to_string()])
            .unwrap();
        assert_eq!(backend.current.lock().unwrap().services[0].http_port, 9888);

        backend.restore_snapshot(&snap).unwrap();
        assert_eq!(*backend.current.lock().unwrap(), initial);
    }

    #[test]
    fn parses_macos_scutil_proxy_override_for_clash_tun_vs_normal_wifi() {
        let tun_ipv4 = r#"
<dictionary> {
  PrimaryInterface : utun4
  PrimaryService : 96FF7E8D-3301-4A55-89C7-F9BEB30392F1
  Router : 198.18.0.1
}
"#;
        let tun_proxies = r#"
<dictionary> {
  FTPPassive : 1
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPEnable : 1
      HTTPPort : 8888
      HTTPProxy : 127.0.0.1
    }
    utun4 : <dictionary> {
      FTPPassive : 1
    }
  }
}
"#;
        assert_eq!(
            parse_macos_scutil_proxy_override(tun_ipv4, tun_proxies, 8888),
            Some("utun4".to_string())
        );

        let normal_wifi_ipv4 = "<dictionary> {\n  PrimaryInterface : en0\n}";
        assert_eq!(
            parse_macos_scutil_proxy_override(normal_wifi_ipv4, tun_proxies, 8888),
            None
        );

        let tun_with_top_level_proxy = r#"
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 8888
  HTTPProxy : 127.0.0.1
  __SCOPED__ : <dictionary> {
    utun4 : <dictionary> {
      FTPPassive : 1
    }
  }
}
"#;
        assert_eq!(
            parse_macos_scutil_proxy_override(tun_ipv4, tun_with_top_level_proxy, 8888),
            None
        );
    }

    #[test]
    fn windows_proxy_override_only_appends_local_when_loopback_bypassed() {
        let with_loopback = vec!["localhost".to_string(), "*.local".to_string()];
        assert_eq!(
            build_windows_proxy_override(&with_loopback),
            "localhost;*.local;<local>"
        );
        let without_loopback = vec!["*.local".to_string()];
        assert_eq!(build_windows_proxy_override(&without_loopback), "*.local");
    }
}
