use rand::RngCore;
use serde::Serialize;
use std::fs::OpenOptions;
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Serialize)]
pub struct SidecarConnection {
    pub port: u16,
    pub token: String,
    pub status: String,
    pub last_error: Option<String>,
}

#[derive(Debug, Default)]
pub struct SidecarInner {
    pub port: u16,
    pub token: String,
    pub status: String,
    pub last_error: Option<String>,
    pub child: Option<Child>,
    pub data_dir: PathBuf,
    pub restart_count: u32,
}

#[derive(Clone, Default)]
pub struct SidecarManager {
    pub inner: Arc<Mutex<SidecarInner>>,
}

pub fn generate_sidecar_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn allocate_free_local_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

pub fn compute_restart_backoff_ms(attempt: u32) -> u64 {
    let exp = attempt.min(5);
    (500u64).saturating_mul(1u64 << exp).min(16_000)
}

impl SidecarManager {
    pub fn snapshot(&self) -> SidecarConnection {
        match self.inner.lock() {
            Ok(guard) => SidecarConnection {
                port: guard.port,
                token: guard.token.clone(),
                status: if guard.status.is_empty() {
                    "starting".to_string()
                } else {
                    guard.status.clone()
                },
                last_error: guard.last_error.clone(),
            },
            Err(_) => SidecarConnection {
                port: 0,
                token: String::new(),
                status: "error".to_string(),
                last_error: Some("Sidecar mutex poisoned".to_string()),
            },
        }
    }

    pub fn data_dir(&self) -> PathBuf {
        self.inner
            .lock()
            .map(|g| g.data_dir.clone())
            .unwrap_or_else(|_| std::env::temp_dir().join("simmock"))
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.data_dir().join("logs")
    }

    #[cfg(debug_assertions)]
    pub fn attach_dev_external(&self, port: u16, token: String, data_dir: PathBuf) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.port = port;
            guard.token = token;
            guard.status = "running".to_string();
            guard.last_error = None;
            guard.child = None;
            guard.data_dir = data_dir;
        }
    }

    pub async fn start(&self, data_dir: &Path, binary_path: Option<PathBuf>) -> Result<(), String> {
        let port = allocate_free_local_port()?;
        let token = generate_sidecar_token();

        std::fs::create_dir_all(data_dir).map_err(|e| format!("mkdir data_dir failed: {e}"))?;
        std::fs::create_dir_all(data_dir.join("logs"))
            .map_err(|e| format!("mkdir logs failed: {e}"))?;

        if let Some(bin) = binary_path {
            let log_path = data_dir.join("logs").join("sidecar.log");
            let stderr_cfg = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());

            let mut child = Command::new(&bin)
                .arg("--control-port")
                .arg(port.to_string())
                .arg("--data-dir")
                .arg(data_dir)
                // Pass X-Sidecar-Token securely over env + stdin; NEVER on argv.
                .env("SIMMOCK_SIDECAR_TOKEN", &token)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(stderr_cfg)
                .spawn()
                .map_err(|e| format!("spawn sidecar failed: {e}"))?;

            if let Some(ref mut stdin) = child.stdin {
                let _ = writeln!(stdin, "{token}");
                let _ = stdin.flush();
            }

            if let Ok(mut guard) = self.inner.lock() {
                guard.port = port;
                guard.token = token;
                guard.data_dir = data_dir.to_path_buf();
                guard.status = "starting".to_string();
                guard.last_error = None;
                guard.child = Some(child);
            }

            self.wait_for_health(port).await?;
        } else if let Ok(mut guard) = self.inner.lock() {
            // Dev mode: external Python sidecar managed alongside Vite
            guard.port = port;
            guard.token = token;
            guard.data_dir = data_dir.to_path_buf();
            guard.status = "dev_external".to_string();
            guard.last_error = None;
        }

        Ok(())
    }

    async fn wait_for_health(&self, port: u16) -> Result<(), String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(800))
            .build()
            .map_err(|e| format!("reqwest init failed: {e}"))?;

        let url = format!("http://127.0.0.1:{port}/health");
        for _ in 0..40 {
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(mut guard) = self.inner.lock() {
                        guard.status = "running".to_string();
                    }
                    return Ok(());
                }
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        if let Ok(mut guard) = self.inner.lock() {
            guard.status = "error".to_string();
            guard.last_error = Some("Sidecar /health timeout".to_string());
        }
        Err("Sidecar /health timeout".to_string())
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut child) = guard.child.take() {
                // Closing stdin triggers EOF watchdog cleanly, then hard-kill if still alive.
                drop(child.stdin.take());
                let _ = child.kill();
                let _ = child.wait();
            }
            guard.status = "stopped".to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_64_hex_chars_and_unique() {
        let t1 = generate_sidecar_token();
        let t2 = generate_sidecar_token();
        assert_eq!(t1.len(), 64);
        assert!(t1.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(t1, t2);
    }

    #[test]
    fn local_port_allocation_returns_nonzero_ephemeral_port() {
        let p = allocate_free_local_port().expect("ephemeral port");
        assert!(p > 0);
    }

    #[test]
    fn backoff_is_bounded() {
        assert_eq!(compute_restart_backoff_ms(0), 500);
        assert_eq!(compute_restart_backoff_ms(1), 1000);
        assert_eq!(compute_restart_backoff_ms(10), 16_000);
    }

    #[test]
    fn attach_dev_external_exposes_running_snapshot() {
        let mgr = SidecarManager::default();
        mgr.attach_dev_external(
            19201,
            "dev-token-123".to_string(),
            PathBuf::from("/tmp/simmock-dev"),
        );
        let snap = mgr.snapshot();
        assert_eq!(snap.port, 19201);
        assert_eq!(snap.token, "dev-token-123");
        assert_eq!(snap.status, "running");
        assert_eq!(snap.last_error, None);
        assert_eq!(mgr.data_dir(), PathBuf::from("/tmp/simmock-dev"));
    }
}
