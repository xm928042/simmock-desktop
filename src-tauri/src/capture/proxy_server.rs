//! Pure-Rust asynchronous HTTP/1.1 and HTTPS CONNECT/MITM traffic capture proxy server.
//!
//! Features:
//! - Loopback/hop self-loop detection (`508 Loop Detected`)
//! - Upstream HTTP proxy chaining (`auto_follow_original` / `manual` with keyring Basic auth)
//! - Dynamic ECDSA P-256 leaf cert MITM decryption and transparent CONNECT bypass tunneling
//! - Zero-buffering streaming passthrough with bounded tee sampling (`body_preview_max_bytes`)
//! - Gzip/deflate/brotli preview decompression (bomb-protected) leaving client bytes lossless
//! - Request/response breakpoint suspension, editing, synthetic `MockReply`, and abort
//! - WebSocket 101 upgrade handshake logging and bidirectional raw frame tunneling
//! - Five-segment timing measurements (`dns_ms`, `tcp_ms`, `tls_ms`, `ttfb_ms`, `download_ms`)
//! - Bounded non-blocking `mpsc` sampling channel so capture backpressure never stalls traffic

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use bytes::Bytes;
use chrono::Utc;
use http::header::{HeaderName, HeaderValue, HOST, PROXY_AUTHORIZATION};
use http::{Method, Request, Response, StatusCode, Uri, Version};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use url::Url;
use uuid::Uuid;

use crate::capture::breakpoints::{sanitize_headers_after_body_edit, BreakpointEngine};
use crate::capture::mitm_ca::MitmCaManager;
use crate::capture::rewrite::{infer_content_type_for_path, RewriteEngine, MAX_MAP_LOCAL_FILE_BYTES};
use crate::capture::types::{
    classify_resource_type, effective_throttle_params, normalize_host, should_decrypt_host,
    CaTrustState, CaptureEntryDetail, CaptureEntryRecord, CaptureEntrySummary, CaptureSettings,
    CaptureTiming, CapturedWsFrame, HttpsDecryptMode, InterceptAction, InterceptPhase,
    PendingIntercept, RewriteRuleKind, TlsCaptureState, UpstreamProxyMode,
};
use crate::capture::ws_frames::WsFrameParser;
use crate::error::DesktopHostError;
use crate::keyring::KeyringVault;

/// Header injected on outbound proxy requests to break recursive proxy loops.
pub const CAPTURE_HOP_HEADER: &str = "x-simmock-capture-hop";
/// Keyring scope for optional manual upstream proxy credentials.
pub const UPSTREAM_PROXY_SECRET_SCOPE: &str = "capture/upstream-proxy";
/// Bounded sampling channel capacity (drops preview record when full, never stalls traffic).
pub const CAPTURE_CHANNEL_CAPACITY: usize = 2048;

type ProxyBoxBody = BoxBody<Bytes, hyper::Error>;

/// Callback invoked whenever a pending breakpoint item is registered or cleared.
pub type InterceptEventCallback = Arc<dyn Fn(Option<PendingIntercept>, usize) + Send + Sync>;

/// Shared runtime dependencies injected into the proxy server.
pub struct ProxySharedContext {
    pub settings: RwLock<CaptureSettings>,
    pub detected_upstream_proxy: RwLock<Option<String>>,
    pub recording_paused: AtomicBool,
    pub total_captured: AtomicU64,
    pub dropped_samples: AtomicU64,
    pub next_seq_no: AtomicI64,
    pub ca: Arc<MitmCaManager>,
    pub breakpoints: Arc<BreakpointEngine>,
    pub rewrite_engine: Arc<RewriteEngine>,
    pub vault: KeyringVault,
    pub record_tx: mpsc::Sender<CaptureEntryRecord>,
    pub on_intercept_event: InterceptEventCallback,
    pub bound_port: AtomicU64,
    pub ca_trust_state: RwLock<CaTrustState>,
    pub spki_browser_launched: AtomicBool,
}

impl ProxySharedContext {
    pub fn snapshot_settings(&self) -> CaptureSettings {
        self.settings.read().map(|g| g.clone()).unwrap_or_default()
    }

    #[must_use]
    pub fn is_https_mitm_active(&self) -> bool {
        let settings = self.snapshot_settings();
        if settings.https_decrypt_mode == HttpsDecryptMode::HttpOnly {
            return false;
        }
        if settings.auto_bypass_https_when_ca_untrusted {
            if self.spki_browser_launched.load(Ordering::Relaxed) {
                return true;
            }
            let trust = self
                .ca_trust_state
                .read()
                .map(|g| *g)
                .unwrap_or(CaTrustState::Unknown);
            return trust == CaTrustState::Trusted;
        }
        true
    }

    pub fn active_upstream_proxy(&self) -> Option<String> {
        let settings = self.snapshot_settings();
        match settings.upstream_proxy_mode {
            UpstreamProxyMode::Direct => None,
            UpstreamProxyMode::AutoFollowOriginal => self
                .detected_upstream_proxy
                .read()
                .ok()
                .and_then(|g| g.clone()),
            UpstreamProxyMode::Manual => settings
                .manual_upstream_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        }
    }

    fn next_seq(&self) -> i64 {
        self.next_seq_no.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn emit_record(&self, record: CaptureEntryRecord) {
        if self.recording_paused.load(Ordering::Relaxed) {
            return;
        }
        match self.record_tx.try_send(record) {
            Ok(()) => {
                self.total_captured.fetch_add(1, Ordering::Relaxed);
            }
            Err(_) => {
                self.dropped_samples.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

/// Running proxy server handle supporting graceful stop.
pub struct ProxyServerHandle {
    pub bound_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    accept_task: AsyncMutex<Option<JoinHandle<()>>>,
}

impl ProxyServerHandle {
    /// Binds and starts the HTTP/HTTPS capture proxy on `bind_host:port`.
    pub async fn start(
        bind_host: &str,
        port: u16,
        ctx: Arc<ProxySharedContext>,
    ) -> Result<Self, DesktopHostError> {
        let addr_str = format!("{bind_host}:{port}");
        let listener = TcpListener::bind(&addr_str).await.map_err(|err| {
            if err.kind() == std::io::ErrorKind::AddrInUse {
                DesktopHostError::new(
                    "capture.port_in_use",
                    format!("抓包端口 {port} 已被占用，请在设置中更换端口后重试"),
                    format!(
                        "Capture port {port} is already in use; change the port in capture settings and retry"
                    ),
                )
            } else {
                DesktopHostError::io(
                    format!("无法绑定抓包监听地址 {addr_str}"),
                    format!("Failed to bind capture listener {addr_str}"),
                    err,
                )
            }
        })?;
        let bound_addr = listener.local_addr().map_err(|err| {
            DesktopHostError::io(
                "读取抓包监听端口失败",
                "Failed to read bound capture port",
                err,
            )
        })?;
        ctx.bound_port
            .store(u64::from(bound_addr.port()), Ordering::SeqCst);

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let ctx_loop = Arc::clone(&ctx);
        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, client_addr)) => {
                                let conn_ctx = Arc::clone(&ctx_loop);
                                tokio::spawn(async move {
                                    let io = TokioIo::new(stream);
                                    let service = service_fn(move |req: Request<Incoming>| {
                                        let req_ctx = Arc::clone(&conn_ctx);
                                        async move {
                                            Ok::<_, Infallible>(handle_proxy_request(req, client_addr, req_ctx).await)
                                        }
                                    });
                                    let _ = server_http1::Builder::new()
                                        .preserve_header_case(true)
                                        .title_case_headers(true)
                                        .serve_connection(io, service)
                                        .with_upgrades()
                                        .await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            bound_addr,
            shutdown_tx,
            accept_task: AsyncMutex::new(Some(accept_task)),
        })
    }

    #[must_use]
    pub fn port(&self) -> u16 {
        self.bound_addr.port()
    }

    /// Signals the accept loop to stop and waits briefly for exit.
    pub async fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
        let maybe_task = self.accept_task.lock().await.take();
        if let Some(mut task) = maybe_task {
            if tokio::time::timeout(Duration::from_millis(500), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
    }
}

struct StreamingBody {
    rx: mpsc::Receiver<Result<Frame<Bytes>, hyper::Error>>,
}

impl Body for StreamingBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        self.rx.poll_recv(cx)
    }
}

fn full_box_body(bytes: Bytes) -> ProxyBoxBody {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

fn build_error_response(status: StatusCode, code: &str, msg: &str) -> Response<ProxyBoxBody> {
    let body = serde_json::json!({
        "error": code,
        "message": msg,
    })
    .to_string();
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("content-length", body.len().to_string())
        .body(full_box_body(Bytes::from(body)))
        .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())))
}

async fn handle_proxy_request(
    req: Request<Incoming>,
    client_addr: SocketAddr,
    ctx: Arc<ProxySharedContext>,
) -> Response<ProxyBoxBody> {
    if req.method() == Method::CONNECT {
        return handle_connect_tunnel(req, client_addr, ctx).await;
    }

    if let Some(resp) = try_serve_mobile_cert_endpoint(&req, &ctx) {
        return resp;
    }

    handle_http_forward(
        req,
        client_addr,
        ctx,
        "http",
        None,
        TlsCaptureState::PlainHttp,
    )
    .await
}

fn try_serve_mobile_cert_endpoint(
    req: &Request<Incoming>,
    ctx: &ProxySharedContext,
) -> Option<Response<ProxyBoxBody>> {
    if req.method() != Method::GET {
        return None;
    }
    let own_port = ctx.bound_port.load(Ordering::Relaxed) as u16;
    let authority = req
        .uri()
        .authority()
        .map(|a| a.to_string())
        .or_else(|| {
            req.headers()
                .get(HOST)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let (host, port) = parse_authority_host_port(&authority, 80);
    let path = req.uri().path();
    let is_proxy_self = authority.is_empty()
        || host.eq_ignore_ascii_case("simmock.local")
        || port == own_port
        || (is_loopback_str(&host) && port == own_port);
    if !is_proxy_self {
        return None;
    }

    match path {
        "/ca.crt" | "/simmock-ca.crt" => {
            let pem = match ctx.ca.root_cert_pem() {
                Ok(p) => p,
                Err(err) => {
                    return Some(build_error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &err.code,
                        &err.message_en,
                    ));
                }
            };
            if pem.contains("PRIVATE KEY") {
                return Some(build_error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "capture.ca_export_blocked",
                    "Refused to serve CA file containing private key marker",
                ));
            }
            Some(
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "application/x-x509-ca-cert")
                    .header(
                        "content-disposition",
                        "attachment; filename=\"simmock-root-ca.crt\"",
                    )
                    .header("cache-control", "no-store")
                    .header("content-length", pem.len().to_string())
                    .body(full_box_body(Bytes::from(pem)))
                    .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new()))),
            )
        }
        "/cert" | "/" => {
            let html = r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SimMock Root CA Setup</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 520px; margin: 40px auto; padding: 0 20px; color: #1f2937; background: #f8fafc; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p, li { font-size: 14px; line-height: 1.6; color: #475569; }
  .btn { display: inline-block; margin: 12px 0; padding: 10px 18px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <h1>SimMock Root CA</h1>
    <p>Download and install the public root certificate below to decrypt HTTPS traffic on your mobile device (private key never leaves the desktop).</p>
    <a class="btn" href="/ca.crt">Download simmock-root-ca.crt</a>
    <ol>
      <li><strong>iOS:</strong> Open Settings &rarr; Profile Downloaded &rarr; Install, then Settings &rarr; General &rarr; About &rarr; Certificate Trust Settings &rarr; Enable full trust.</li>
      <li><strong>Android:</strong> Open Settings &rarr; Security &rarr; Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate.</li>
    </ol>
  </div>
</body>
</html>"#;
            Some(
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/html; charset=utf-8")
                    .header("cache-control", "no-store")
                    .header("content-length", html.len().to_string())
                    .body(full_box_body(Bytes::from_static(html.as_bytes())))
                    .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new()))),
            )
        }
        _ => None,
    }
}

async fn handle_connect_tunnel(
    req: Request<Incoming>,
    client_addr: SocketAddr,
    ctx: Arc<ProxySharedContext>,
) -> Response<ProxyBoxBody> {
    let started = Instant::now();
    let started_at_ms = Utc::now().timestamp_millis();
    let authority = req
        .uri()
        .authority()
        .map(|a| a.to_string())
        .unwrap_or_else(|| req.uri().to_string());
    let (host, port) = parse_authority_host_port(&authority, 443);
    let own_port = ctx.bound_port.load(Ordering::Relaxed) as u16;

    if req.headers().contains_key(CAPTURE_HOP_HEADER)
        || (is_loopback_str(&host) && port == own_port)
    {
        emit_error_entry(
            &ctx,
            "https",
            &host,
            port,
            "CONNECT",
            &authority,
            client_addr,
            TlsCaptureState::TlsFailed,
            "capture.loop_detected",
            "Proxy self-loop detected",
            started_at_ms,
            started.elapsed().as_secs_f64() * 1000.0,
        );
        return build_error_response(
            StatusCode::LOOP_DETECTED,
            "capture.loop_detected",
            "Proxy self-loop detected",
        );
    }

    let settings = ctx.snapshot_settings();
    let should_mitm = ctx.is_https_mitm_active() && should_decrypt_host(&host, &settings);
    let on_upgrade = hyper::upgrade::on(req);

    if should_mitm {
        let host_clone = host.clone();
        let ctx_clone = Arc::clone(&ctx);
        tokio::spawn(async move {
            let Ok(upgraded) = on_upgrade.await else {
                return;
            };
            let leaf_cfg = match ctx_clone.ca.issue_leaf_config(&host_clone) {
                Ok(cfg) => cfg,
                Err(err) => {
                    emit_error_entry(
                        &ctx_clone,
                        "https",
                        &host_clone,
                        port,
                        "CONNECT",
                        &format!("/{host_clone}:{port}"),
                        client_addr,
                        TlsCaptureState::TlsFailed,
                        &err.code,
                        &err.message_en,
                        started_at_ms,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    return;
                }
            };
            let acceptor = TlsAcceptor::from(leaf_cfg);
            let tls_stream = match acceptor.accept(TokioIo::new(upgraded)).await {
                Ok(stream) => stream,
                Err(err) => {
                    emit_error_entry(
                        &ctx_clone,
                        "https",
                        &host_clone,
                        port,
                        "CONNECT",
                        "/",
                        client_addr,
                        TlsCaptureState::TlsFailed,
                        "capture.tls_handshake_failed",
                        &format!("Client TLS handshake failed (untrusted CA or pinning): {err}"),
                        started_at_ms,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    return;
                }
            };

            let io = TokioIo::new(tls_stream);
            let target_authority = if port == 443 {
                host_clone.clone()
            } else {
                format!("{host_clone}:{port}")
            };
            let svc = service_fn(move |inner_req: Request<Incoming>| {
                let inner_ctx = Arc::clone(&ctx_clone);
                let inner_auth = target_authority.clone();
                async move {
                    Ok::<_, Infallible>(
                        handle_http_forward(
                            inner_req,
                            client_addr,
                            inner_ctx,
                            "https",
                            Some(inner_auth),
                            TlsCaptureState::MitmDecrypted,
                        )
                        .await,
                    )
                }
            });
            let _ = server_http1::Builder::new()
                .preserve_header_case(true)
                .title_case_headers(true)
                .serve_connection(io, svc)
                .with_upgrades()
                .await;
        });

        Response::builder()
            .status(StatusCode::OK)
            .body(full_box_body(Bytes::new()))
            .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())))
    } else {
        let upstream_proxy = ctx.active_upstream_proxy();
        let host_clone = host.clone();
        let ctx_clone = Arc::clone(&ctx);
        tokio::spawn(async move {
            let Ok(upgraded) = on_upgrade.await else {
                return;
            };
            let connect_res = connect_tcp_or_tunnel(
                &host_clone,
                port,
                upstream_proxy.as_deref(),
                &ctx_clone.vault,
            )
            .await;
            let (mut upstream_tcp, remote_ip, dns_ms, tcp_ms) = match connect_res {
                Ok(val) => val,
                Err((code, msg)) => {
                    emit_error_entry(
                        &ctx_clone,
                        "https",
                        &host_clone,
                        port,
                        "CONNECT",
                        "/",
                        client_addr,
                        TlsCaptureState::BypassTunnel,
                        &code,
                        &msg,
                        started_at_ms,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    return;
                }
            };
            let mut client_io = TokioIo::new(upgraded);
            let copied = tokio::io::copy_bidirectional(&mut client_io, &mut upstream_tcp).await;
            let (req_bytes, resp_bytes) = copied.unwrap_or((0, 0));
            let total_ms = started.elapsed().as_secs_f64() * 1000.0;
            let record = CaptureEntryRecord {
                detail: CaptureEntryDetail {
                    summary: CaptureEntrySummary {
                        id: Uuid::new_v4().to_string(),
                        seq_no: ctx_clone.next_seq(),
                        scheme: "https".to_string(),
                        host: host_clone,
                        port,
                        method: "CONNECT".to_string(),
                        path: "/".to_string(),
                        query_string: String::new(),
                        status_code: Some(200),
                        content_type: "tunnel".to_string(),
                        resource_type: "other".to_string(),
                        tls_state: TlsCaptureState::BypassTunnel,
                        is_replay: false,
                        intercepted_phase: None,
                        error_code: None,
                        request_size: req_bytes,
                        response_size: resp_bytes,
                        duration_ms: total_ms,
                        started_at_ms,
                        req_truncated: false,
                        resp_truncated: false,
                        is_binary: true,
                        matched_rule: None,
                        ws_frame_count: 0,
                    },
                    reason: "Connection Established".to_string(),
                    protocol: "HTTP/1.1".to_string(),
                    client_addr: client_addr.to_string(),
                    remote_ip,
                    upstream_proxy_used: upstream_proxy,
                    timing: CaptureTiming {
                        dns_ms,
                        tcp_ms,
                        tls_ms: 0.0,
                        ttfb_ms: 0.0,
                        download_ms: (total_ms - dns_ms - tcp_ms).max(0.0),
                        total_ms,
                    },
                    request_headers: BTreeMap::new(),
                    response_headers: BTreeMap::new(),
                    request_body_preview: String::new(),
                    response_body_preview: String::new(),
                    request_body_is_base64: false,
                    response_body_is_base64: false,
                    error_message: None,
                    ws_frames: Vec::new(),
                },
                request_body_blob: Vec::new(),
                response_body_blob: Vec::new(),
            };
            ctx_clone.emit_record(record);
        });

        Response::builder()
            .status(StatusCode::OK)
            .body(full_box_body(Bytes::new()))
            .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())))
    }
}

async fn handle_http_forward(
    req: Request<Incoming>,
    client_addr: SocketAddr,
    ctx: Arc<ProxySharedContext>,
    scheme: &str,
    default_authority: Option<String>,
    tls_state: TlsCaptureState,
) -> Response<ProxyBoxBody> {
    let started = Instant::now();
    let started_at_ms = Utc::now().timestamp_millis();
    let settings = ctx.snapshot_settings();
    let own_port = ctx.bound_port.load(Ordering::Relaxed) as u16;

    let mut method = req.method().clone();
    let req_headers_map = header_map_to_btree(req.headers());
    let mut default_port = if scheme == "https" { 443 } else { 80 };

    let authority = req
        .uri()
        .authority()
        .map(|a| a.to_string())
        .or(default_authority)
        .or_else(|| {
            req.headers()
                .get(HOST)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let (mut host, mut port) = parse_authority_host_port(&authority, default_port);
    let mut path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let mut full_url = build_url(scheme, &host, port, &path_and_query);
    let (mut path, mut query_string) = split_path_and_query(&path_and_query);

    if req.headers().contains_key(CAPTURE_HOP_HEADER)
        || (is_loopback_str(&host) && port == own_port)
    {
        emit_error_entry(
            &ctx,
            scheme,
            &host,
            port,
            method.as_str(),
            &path,
            client_addr,
            tls_state,
            "capture.loop_detected",
            "Proxy self-loop detected",
            started_at_ms,
            started.elapsed().as_secs_f64() * 1000.0,
        );
        return build_error_response(
            StatusCode::LOOP_DETECTED,
            "capture.loop_detected",
            "Proxy self-loop detected",
        );
    }

    let is_ws_upgrade = req
        .headers()
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    if is_ws_upgrade {
        return handle_websocket_upgrade(
            req,
            client_addr,
            ctx,
            scheme,
            &host,
            port,
            &path,
            &query_string,
            tls_state,
            started,
            started_at_ms,
        )
        .await;
    }

    let skip_bp = req.headers().contains_key("x-simmock-skip-breakpoints");

    let mut req_headers_final = req_headers_map.clone();
    req_headers_final.remove("x-simmock-skip-breakpoints");

    let mut scheme = scheme.to_string();
    let mut intercepted_phase: Option<InterceptPhase> = None;
    let mut matched_rule_label: Option<String> = None;
    let (throttle_latency_ms, throttle_down_kbps, throttle_up_kbps) =
        effective_throttle_params(&settings);

    // Collect request body (bounded by preview/breakpoint max).
    let max_collect = settings
        .body_preview_max_bytes
        .max(settings.breakpoint_max_body_bytes);
    let (req_bytes_raw, req_truncated) = read_incoming_bounded(req.into_body(), max_collect).await;
    let mut req_body_bytes = req_bytes_raw;
    let mut req_size = req_body_bytes.len() as u64;

    if throttle_latency_ms > 0 {
        tokio::time::sleep(Duration::from_millis(throttle_latency_ms)).await;
    }
    if throttle_up_kbps > 0 && !req_body_bytes.is_empty() {
        throttle_sleep_for_bytes(req_body_bytes.len(), throttle_up_kbps).await;
    }

    // 0. Non-blocking automatic rewrite rules (`MapLocalFile` / `MapLocalMock` / `MapRemote` / `Rewrite`)
    let matched_rewrite = ctx.rewrite_engine.match_request(method.as_str(), &full_url);
    if let Some(ref rw_rule) = matched_rewrite {
        matched_rule_label = Some(format!("{}: {}", rewrite_kind_badge(rw_rule.kind), rw_rule.name));
        match rw_rule.kind {
            RewriteRuleKind::MapLocalFile => {
                let fp = rw_rule.local_file_path.as_deref().unwrap_or("").trim();
                let meta = match std::fs::metadata(fp) {
                    Ok(m) => m,
                    Err(err) => {
                        let msg = format!("Map Local file not accessible ({fp}): {err}");
                        emit_error_entry(
                            &ctx,
                            &scheme,
                            &host,
                            port,
                            method.as_str(),
                            &path,
                            client_addr,
                            tls_state,
                            "capture.map_local_failed",
                            &msg,
                            started_at_ms,
                            started.elapsed().as_secs_f64() * 1000.0,
                        );
                        return build_error_response(
                            StatusCode::NOT_FOUND,
                            "capture.map_local_failed",
                            &msg,
                        );
                    }
                };
                if meta.len() > MAX_MAP_LOCAL_FILE_BYTES {
                    let msg = "Map Local file exceeded 16 MB safety cap";
                    emit_error_entry(
                        &ctx,
                        &scheme,
                        &host,
                        port,
                        method.as_str(),
                        &path,
                        client_addr,
                        tls_state,
                        "capture.map_local_too_large",
                        msg,
                        started_at_ms,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    return build_error_response(
                        StatusCode::BAD_GATEWAY,
                        "capture.map_local_too_large",
                        msg,
                    );
                }
                let file_bytes = match std::fs::read(fp) {
                    Ok(b) => b,
                    Err(err) => {
                        let msg = format!("Failed reading Map Local file ({fp}): {err}");
                        return build_error_response(
                            StatusCode::BAD_GATEWAY,
                            "capture.map_local_failed",
                            &msg,
                        );
                    }
                };
                let ct = infer_content_type_for_path(fp).to_string();
                let mut resp_headers = BTreeMap::new();
                resp_headers.insert("content-type".to_string(), ct.clone());
                resp_headers.insert("content-length".to_string(), file_bytes.len().to_string());
                resp_headers.insert("x-simmock-rewrite-rule".to_string(), rw_rule.name.clone());
                let (req_preview, req_is_b64) =
                    preview_bytes_for_storage(&req_body_bytes, settings.body_preview_max_bytes);
                let (resp_preview, resp_is_b64) =
                    preview_bytes_for_storage(&file_bytes, settings.body_preview_max_bytes);
                let total_ms = started.elapsed().as_secs_f64() * 1000.0;
                ctx.emit_record(CaptureEntryRecord {
                    detail: CaptureEntryDetail {
                        summary: CaptureEntrySummary {
                            id: Uuid::new_v4().to_string(),
                            seq_no: ctx.next_seq(),
                            scheme,
                            host,
                            port,
                            method: method.as_str().to_string(),
                            path: path.clone(),
                            query_string,
                            status_code: Some(200),
                            resource_type: classify_resource_type(&ct, &path),
                            content_type: ct,
                            tls_state,
                            is_replay: false,
                            intercepted_phase: None,
                            error_code: None,
                            request_size: req_size,
                            response_size: file_bytes.len() as u64,
                            duration_ms: total_ms,
                            started_at_ms,
                            req_truncated,
                            resp_truncated: false,
                            is_binary: resp_is_b64,
                            matched_rule: matched_rule_label,
                            ws_frame_count: 0,
                        },
                        reason: "OK".to_string(),
                        protocol: "HTTP/1.1".to_string(),
                        client_addr: client_addr.to_string(),
                        remote_ip: "local-file".to_string(),
                        upstream_proxy_used: None,
                        timing: CaptureTiming {
                            total_ms,
                            ..Default::default()
                        },
                        request_headers: req_headers_final,
                        response_headers: resp_headers.clone(),
                        request_body_preview: req_preview.text,
                        response_body_preview: resp_preview.text,
                        request_body_is_base64: req_is_b64,
                        response_body_is_base64: resp_is_b64,
                        error_message: None,
                        ws_frames: Vec::new(),
                    },
                    request_body_blob: req_preview.bytes,
                    response_body_blob: resp_preview.bytes,
                });
                let mut builder = Response::builder().status(StatusCode::OK);
                for (k, v) in &resp_headers {
                    if let (Ok(hn), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(v),
                    ) {
                        builder = builder.header(hn, hv);
                    }
                }
                return builder
                    .body(full_box_body(Bytes::from(file_bytes)))
                    .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())));
            }
            RewriteRuleKind::MapLocalMock => {
                match RewriteEngine::apply_map_local_mock(rw_rule, &path, &query_string, None) {
                    Ok(mapped) => {
                        if mapped.port == own_port {
                            return build_error_response(
                                StatusCode::LOOP_DETECTED,
                                "capture.loop_detected",
                                "MapLocalMock target port cannot equal capture proxy port",
                            );
                        }
                        req_headers_final
                            .insert("x-simmock-mapped-from".to_string(), full_url.clone());
                        req_headers_final.retain(|k, _| !k.eq_ignore_ascii_case("host"));
                        scheme = mapped.scheme;
                        host = mapped.host;
                        port = mapped.port;
                        path = mapped.path;
                        query_string = mapped.query;
                        path_and_query = if query_string.is_empty() {
                            path.clone()
                        } else {
                            format!("{path}?{query_string}")
                        };
                        full_url = build_url(&scheme, &host, port, &path_and_query);
                    }
                    Err(err) => {
                        emit_error_entry(
                            &ctx,
                            &scheme,
                            &host,
                            port,
                            method.as_str(),
                            &path,
                            client_addr,
                            tls_state,
                            &err.code,
                            &err.message_en,
                            started_at_ms,
                            started.elapsed().as_secs_f64() * 1000.0,
                        );
                        return build_error_response(
                            StatusCode::BAD_GATEWAY,
                            &err.code,
                            &err.message_en,
                        );
                    }
                }
            }
            RewriteRuleKind::MapRemote => {
                match RewriteEngine::apply_map_remote(rw_rule, &path, &query_string) {
                    Ok(mapped) => {
                        req_headers_final.retain(|k, _| !k.eq_ignore_ascii_case("host"));
                        scheme = mapped.scheme;
                        host = mapped.host;
                        port = mapped.port;
                        path = mapped.path;
                        query_string = mapped.query;
                        path_and_query = if query_string.is_empty() {
                            path.clone()
                        } else {
                            format!("{path}?{query_string}")
                        };
                        full_url = build_url(&scheme, &host, port, &path_and_query);
                    }
                    Err(err) => {
                        return build_error_response(
                            StatusCode::BAD_REQUEST,
                            &err.code,
                            &err.message_en,
                        );
                    }
                }
            }
            RewriteRuleKind::Rewrite => {
                RewriteEngine::apply_request_actions(
                    &rw_rule.actions,
                    &mut req_headers_final,
                    &mut query_string,
                    &mut req_body_bytes,
                );
                req_size = req_body_bytes.len() as u64;
                path_and_query = if query_string.is_empty() {
                    path.clone()
                } else {
                    format!("{path}?{query_string}")
                };
                full_url = build_url(&scheme, &host, port, &path_and_query);
            }
        }
    }
    let has_resp_rewrite = matched_rewrite
        .as_ref()
        .map(|r| r.kind == RewriteRuleKind::Rewrite && RewriteEngine::has_response_actions(r))
        .unwrap_or(false);

    // 1. Request Breakpoint check
    if !skip_bp && req_body_bytes.len() <= settings.breakpoint_max_body_bytes {
        if let Some(rule) = ctx.breakpoints.match_request(method.as_str(), &full_url) {
            let entry_id = Uuid::new_v4().to_string();
            let intercept_id = Uuid::new_v4().to_string();
            let (body_text, is_binary) = bytes_to_editable_text(&req_body_bytes);
            let pending = PendingIntercept {
                intercept_id: intercept_id.clone(),
                entry_id: entry_id.clone(),
                rule_id: rule.id.clone(),
                rule_name: rule.name.clone(),
                phase: InterceptPhase::Request,
                method: method.as_str().to_string(),
                url: full_url.clone(),
                status_code: None,
                reason: String::new(),
                headers: req_headers_final.clone(),
                body_text,
                is_binary,
                created_at_ms: Utc::now().timestamp_millis(),
                timeout_secs: settings.breakpoint_timeout_secs,
            };
            let cb = Arc::clone(&ctx.on_intercept_event);
            let outcome = ctx
                .breakpoints
                .suspend_and_wait(
                    pending,
                    Duration::from_secs(settings.breakpoint_timeout_secs),
                    |meta| {
                        cb(Some(meta.clone()), ctx.breakpoints.pending_count());
                    },
                )
                .await;
            (ctx.on_intercept_event)(None, ctx.breakpoints.pending_count());
            intercepted_phase = Some(InterceptPhase::Request);

            match outcome.resolution.action {
                InterceptAction::Abort => {
                    emit_error_entry(
                        &ctx,
                        &scheme,
                        &host,
                        port,
                        method.as_str(),
                        &path,
                        client_addr,
                        tls_state,
                        "capture.intercept_aborted",
                        "Request aborted at breakpoint",
                        started_at_ms,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                    return build_error_response(
                        StatusCode::BAD_GATEWAY,
                        "capture.intercept_aborted",
                        "Request aborted at breakpoint",
                    );
                }
                InterceptAction::MockReply => {
                    let status =
                        StatusCode::from_u16(outcome.resolution.status_code.unwrap_or(200))
                            .unwrap_or(StatusCode::OK);
                    let reason = outcome
                        .resolution
                        .reason
                        .unwrap_or_else(|| status.canonical_reason().unwrap_or("OK").to_string());
                    let resp_bytes = decode_resolution_body(
                        outcome.resolution.body_text.as_deref(),
                        outcome.resolution.body_is_base64,
                    );
                    let resp_headers = sanitize_headers_after_body_edit(
                        outcome
                            .resolution
                            .headers
                            .as_ref()
                            .unwrap_or(&BTreeMap::new()),
                        resp_bytes.len(),
                        true,
                    );
                    let mut builder = Response::builder().status(status);
                    for (k, v) in &resp_headers {
                        if let (Ok(hn), Ok(hv)) = (
                            HeaderName::from_bytes(k.as_bytes()),
                            HeaderValue::from_str(v),
                        ) {
                            builder = builder.header(hn, hv);
                        }
                    }
                    let resp_ct =
                        lookup_header_ci(&resp_headers, "content-type").unwrap_or_default();
                    let (req_preview, req_is_b64) =
                        preview_bytes_for_storage(&req_body_bytes, settings.body_preview_max_bytes);
                    let (resp_preview, resp_is_b64) =
                        preview_bytes_for_storage(&resp_bytes, settings.body_preview_max_bytes);
                    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
                    ctx.emit_record(CaptureEntryRecord {
                        detail: CaptureEntryDetail {
                            summary: CaptureEntrySummary {
                                id: entry_id,
                                seq_no: ctx.next_seq(),
                                scheme: scheme.clone(),
                                host,
                                port,
                                method: method.as_str().to_string(),
                                path: path.clone(),
                                query_string,
                                status_code: Some(status.as_u16()),
                                resource_type: classify_resource_type(&resp_ct, &path),
                                content_type: resp_ct,
                                tls_state,
                                is_replay: false,
                                intercepted_phase: Some(InterceptPhase::Request),
                                error_code: None,
                                request_size: req_size,
                                response_size: resp_bytes.len() as u64,
                                duration_ms: total_ms,
                                started_at_ms,
                                req_truncated,
                                resp_truncated: false,
                                is_binary: resp_is_b64,
                                matched_rule: matched_rule_label.clone(),
                                ws_frame_count: 0,
                            },
                            reason,
                            protocol: "HTTP/1.1".to_string(),
                            client_addr: client_addr.to_string(),
                            remote_ip: "mock-reply".to_string(),
                            upstream_proxy_used: None,
                            timing: CaptureTiming {
                                total_ms,
                                ..Default::default()
                            },
                            request_headers: req_headers_final,
                            response_headers: resp_headers,
                            request_body_preview: req_preview.text,
                            response_body_preview: resp_preview.text,
                            request_body_is_base64: req_is_b64,
                            response_body_is_base64: resp_is_b64,
                            error_message: None,
                            ws_frames: Vec::new(),
                        },
                        request_body_blob: req_preview.bytes,
                        response_body_blob: resp_preview.bytes,
                    });
                    return builder
                        .body(full_box_body(Bytes::from(resp_bytes)))
                        .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())));
                }
                InterceptAction::Execute => {
                    if let Some(m) = outcome.resolution.method.as_deref() {
                        if let Ok(parsed) = Method::from_bytes(m.trim().as_bytes()) {
                            method = parsed;
                        }
                    }
                    if let Some(new_url) = outcome.resolution.url.as_deref() {
                        if let Ok(u) = Url::parse(new_url.trim()) {
                            let new_scheme = u.scheme();
                            if matches!(new_scheme, "http" | "https") {
                                scheme = new_scheme.to_string();
                                default_port = if scheme == "https" { 443 } else { 80 };
                            }
                            if let Some(h) = u.host_str() {
                                host = h.to_string();
                            }
                            port = u.port_or_known_default().unwrap_or(default_port);
                            path = u.path().to_string();
                            query_string = u.query().unwrap_or("").to_string();
                            path_and_query = if query_string.is_empty() {
                                path.clone()
                            } else {
                                format!("{path}?{query_string}")
                            };
                            full_url = build_url(&scheme, &host, port, &path_and_query);
                        }
                    }
                    let body_edited = outcome.resolution.body_text.is_some();
                    if let Some(new_body_text) = outcome.resolution.body_text.as_deref() {
                        req_body_bytes = decode_resolution_body(
                            Some(new_body_text),
                            outcome.resolution.body_is_base64,
                        );
                        req_size = req_body_bytes.len() as u64;
                    }
                    let base_headers = outcome
                        .resolution
                        .headers
                        .as_ref()
                        .unwrap_or(&req_headers_final);
                    req_headers_final = sanitize_headers_after_body_edit(
                        base_headers,
                        req_body_bytes.len(),
                        body_edited,
                    );
                    if is_loopback_str(&host) && port == own_port {
                        emit_error_entry(
                            &ctx,
                            &scheme,
                            &host,
                            port,
                            method.as_str(),
                            &path,
                            client_addr,
                            tls_state,
                            "capture.loop_detected",
                            "Proxy self-loop detected after breakpoint URL rewrite",
                            started_at_ms,
                            started.elapsed().as_secs_f64() * 1000.0,
                        );
                        return build_error_response(
                            StatusCode::LOOP_DETECTED,
                            "capture.loop_detected",
                            "Proxy self-loop detected after breakpoint URL rewrite",
                        );
                    }
                }
                InterceptAction::Skip => {}
            }
        }
    }

    // 2. Connect upstream (direct or chained through upstream HTTP proxy; never proxy local MapLocalMock loopback)
    let is_local_mock_map = matches!(
        matched_rewrite.as_ref().map(|r| r.kind),
        Some(RewriteRuleKind::MapLocalMock)
    );
    let upstream_proxy = if is_local_mock_map {
        None
    } else {
        ctx.active_upstream_proxy()
    };
    let use_proxy_absolute_uri = scheme == "http" && upstream_proxy.is_some();

    let (tcp_stream, remote_ip, dns_ms, tcp_ms) = match connect_tcp_or_tunnel_for_scheme(
        &scheme,
        &host,
        port,
        upstream_proxy.as_deref(),
        &ctx.vault,
    )
    .await
    {
        Ok(val) => val,
        Err((code, msg)) => {
            emit_error_entry(
                &ctx,
                &scheme,
                &host,
                port,
                method.as_str(),
                &path,
                client_addr,
                tls_state,
                &code,
                &msg,
                started_at_ms,
                started.elapsed().as_secs_f64() * 1000.0,
            );
            return build_error_response(StatusCode::BAD_GATEWAY, &code, &msg);
        }
    };

    // Build outbound HTTP/1.1 request
    let req_uri_str = if use_proxy_absolute_uri {
        full_url.clone()
    } else {
        path_and_query.clone()
    };
    let Ok(parsed_uri) = req_uri_str.parse::<Uri>() else {
        return build_error_response(
            StatusCode::BAD_REQUEST,
            "capture.invalid_url",
            "Malformed outbound URI",
        );
    };
    let mut out_builder = Request::builder()
        .method(method.clone())
        .uri(parsed_uri)
        .version(Version::HTTP_11);
    for (k, v) in &req_headers_final {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection"
                | "proxy-authorization"
                | "transfer-encoding"
                | "keep-alive"
                | "te"
                | "connection"
                | "content-length"
        ) || lower == CAPTURE_HOP_HEADER
        {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            out_builder = out_builder.header(hn, hv);
        }
    }
    if !req_body_bytes.is_empty()
        || matches!(method, Method::POST | Method::PUT | Method::PATCH)
    {
        out_builder = out_builder.header("content-length", req_body_bytes.len().to_string());
    }
    if !req_headers_final
        .keys()
        .any(|k| k.eq_ignore_ascii_case("host"))
    {
        let host_hdr = if port == default_port {
            host.clone()
        } else {
            format!("{host}:{port}")
        };
        out_builder = out_builder.header(HOST, host_hdr);
    }
    out_builder = out_builder.header(CAPTURE_HOP_HEADER, "1");
    if use_proxy_absolute_uri {
        if let Some(auth_hdr) = build_upstream_proxy_auth_header(&ctx.vault) {
            out_builder = out_builder.header(PROXY_AUTHORIZATION, auth_hdr);
        }
    }
    let out_req = match out_builder.body(full_box_body(Bytes::from(req_body_bytes.clone()))) {
        Ok(r) => r,
        Err(err) => {
            return build_error_response(
                StatusCode::BAD_REQUEST,
                "capture.request_build_failed",
                &format!("Failed to build outbound request: {err}"),
            );
        }
    };

    let ttfb_start = Instant::now();
    let (resp, tls_ms) = if scheme == "https" {
        let tls_start = Instant::now();
        let connector = build_upstream_tls_connector(settings.allow_insecure_upstream);
        let server_name = match parse_server_name(&host) {
            Ok(name) => name,
            Err(msg) => {
                return build_error_response(
                    StatusCode::BAD_GATEWAY,
                    "capture.invalid_tls_host",
                    &msg,
                );
            }
        };
        let tls_stream = match connector.connect(server_name, tcp_stream).await {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("Upstream TLS handshake failed: {err}");
                emit_error_entry(
                    &ctx,
                    &scheme,
                    &host,
                    port,
                    method.as_str(),
                    &path,
                    client_addr,
                    TlsCaptureState::TlsFailed,
                    "capture.upstream_tls_failed",
                    &msg,
                    started_at_ms,
                    started.elapsed().as_secs_f64() * 1000.0,
                );
                return build_error_response(
                    StatusCode::BAD_GATEWAY,
                    "capture.upstream_tls_failed",
                    &msg,
                );
            }
        };
        let tls_elapsed = tls_start.elapsed().as_secs_f64() * 1000.0;
        let send_res = send_hyper_http1(TokioIo::new(tls_stream), out_req).await;
        match send_res {
            Ok(r) => (r, tls_elapsed),
            Err(msg) => {
                emit_error_entry(
                    &ctx,
                    &scheme,
                    &host,
                    port,
                    method.as_str(),
                    &path,
                    client_addr,
                    tls_state,
                    "capture.upstream_failed",
                    &msg,
                    started_at_ms,
                    started.elapsed().as_secs_f64() * 1000.0,
                );
                return build_error_response(
                    StatusCode::BAD_GATEWAY,
                    "capture.upstream_failed",
                    &msg,
                );
            }
        }
    } else {
        match send_hyper_http1(TokioIo::new(tcp_stream), out_req).await {
            Ok(r) => (r, 0.0),
            Err(msg) => {
                let code = if upstream_proxy.is_some() {
                    "capture.upstream_proxy_failed"
                } else {
                    "capture.upstream_failed"
                };
                emit_error_entry(
                    &ctx,
                    &scheme,
                    &host,
                    port,
                    method.as_str(),
                    &path,
                    client_addr,
                    tls_state,
                    code,
                    &msg,
                    started_at_ms,
                    started.elapsed().as_secs_f64() * 1000.0,
                );
                return build_error_response(StatusCode::BAD_GATEWAY, code, &msg);
            }
        }
    };

    let ttfb_ms = (ttfb_start.elapsed().as_secs_f64() * 1000.0 - tls_ms).max(0.0);
    let mut status = resp.status();
    let mut reason = status.canonical_reason().unwrap_or("").to_string();
    let mut resp_headers = header_map_to_btree(resp.headers());
    let content_encoding = lookup_header_ci(&resp_headers, "content-encoding").unwrap_or_default();
    let resp_ct_initial = lookup_header_ci(&resp_headers, "content-type").unwrap_or_default();

    // 3. Response Breakpoint / automatic response Rewrite path
    let matched_resp_rule = if !skip_bp {
        ctx.breakpoints
            .match_response(method.as_str(), &full_url, status.as_u16())
    } else {
        None
    };

    if matched_resp_rule.is_some() || has_resp_rewrite {
        let dl_start = Instant::now();
        let (raw_resp, resp_truncated) =
            read_incoming_bounded(resp.into_body(), settings.breakpoint_max_body_bytes).await;
        let dl_ms = dl_start.elapsed().as_secs_f64() * 1000.0;

        let mut final_bytes = raw_resp.clone();
        if has_resp_rewrite && !resp_truncated {
            let mut decoded = decompress_preview_bounded(
                &raw_resp,
                &content_encoding,
                settings.breakpoint_max_body_bytes,
            );
            let mut code_num = status.as_u16();
            if let Some(ref rw_rule) = matched_rewrite {
                if RewriteEngine::apply_response_actions(
                    &rw_rule.actions,
                    &mut code_num,
                    &mut resp_headers,
                    &mut decoded,
                ) {
                    if let Ok(sc) = StatusCode::from_u16(code_num) {
                        status = sc;
                        reason = sc.canonical_reason().unwrap_or("").to_string();
                    }
                    final_bytes = decoded;
                }
            }
        }
        if let Some(rule) = matched_resp_rule {
            if !resp_truncated && final_bytes.len() <= settings.breakpoint_max_body_bytes {
                let decoded_for_edit = decompress_preview_bounded(
                    &final_bytes,
                    if has_resp_rewrite { "" } else { &content_encoding },
                    settings.breakpoint_max_body_bytes,
                );
                let decompression_hit_cap = !content_encoding.is_empty()
                    && !has_resp_rewrite
                    && decoded_for_edit.len() >= settings.breakpoint_max_body_bytes;
                if !decompression_hit_cap {
                    let (body_text, is_binary) = bytes_to_editable_text(&decoded_for_edit);
                    let entry_id = Uuid::new_v4().to_string();
                    let pending = PendingIntercept {
                        intercept_id: Uuid::new_v4().to_string(),
                        entry_id: entry_id.clone(),
                        rule_id: rule.id,
                        rule_name: rule.name,
                        phase: InterceptPhase::Response,
                        method: method.as_str().to_string(),
                        url: full_url,
                        status_code: Some(status.as_u16()),
                        reason: reason.clone(),
                        headers: resp_headers.clone(),
                        body_text,
                        is_binary,
                        created_at_ms: Utc::now().timestamp_millis(),
                        timeout_secs: settings.breakpoint_timeout_secs,
                    };
                    let cb = Arc::clone(&ctx.on_intercept_event);
                    let outcome = ctx
                        .breakpoints
                        .suspend_and_wait(
                            pending,
                            Duration::from_secs(settings.breakpoint_timeout_secs),
                            |meta| {
                                cb(Some(meta.clone()), ctx.breakpoints.pending_count());
                            },
                        )
                        .await;
                    (ctx.on_intercept_event)(None, ctx.breakpoints.pending_count());
                    intercepted_phase = Some(InterceptPhase::Response);

                    match outcome.resolution.action {
                        InterceptAction::Abort => {
                            emit_error_entry(
                                &ctx,
                                &scheme,
                                &host,
                                port,
                                method.as_str(),
                                &path,
                                client_addr,
                                tls_state,
                                "capture.intercept_aborted",
                                "Response aborted at breakpoint",
                                started_at_ms,
                                started.elapsed().as_secs_f64() * 1000.0,
                            );
                            return build_error_response(
                                StatusCode::BAD_GATEWAY,
                                "capture.intercept_aborted",
                                "Response aborted at breakpoint",
                            );
                        }
                        InterceptAction::Execute => {
                            if let Some(code) = outcome.resolution.status_code {
                                if let Ok(sc) = StatusCode::from_u16(code) {
                                    status = sc;
                                }
                            }
                            if let Some(r) = outcome.resolution.reason {
                                reason = r;
                            }
                            if let Some(new_body_text) = outcome.resolution.body_text.as_deref() {
                                final_bytes = decode_resolution_body(
                                    Some(new_body_text),
                                    outcome.resolution.body_is_base64,
                                );
                            } else {
                                final_bytes = decoded_for_edit;
                            }
                            let base_headers =
                                outcome.resolution.headers.as_ref().unwrap_or(&resp_headers);
                            resp_headers =
                                sanitize_headers_after_body_edit(base_headers, final_bytes.len(), true);
                        }
                        InterceptAction::Skip | InterceptAction::MockReply => {}
                    }
                }
            }
        }

        if throttle_down_kbps > 0 && !final_bytes.is_empty() {
            throttle_sleep_for_bytes(final_bytes.len(), throttle_down_kbps).await;
        }

        let resp_ct = lookup_header_ci(&resp_headers, "content-type").unwrap_or(resp_ct_initial);
        let (req_preview, req_is_b64) =
            preview_bytes_for_storage(&req_body_bytes, settings.body_preview_max_bytes);
        let preview_source = if (intercepted_phase == Some(InterceptPhase::Response)
            || has_resp_rewrite)
            && !resp_headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("content-encoding"))
        {
            final_bytes.clone()
        } else {
            decompress_preview_bounded(
                &final_bytes,
                &content_encoding,
                settings.body_preview_max_bytes,
            )
        };
        let (resp_preview, resp_is_b64) =
            preview_bytes_for_storage(&preview_source, settings.body_preview_max_bytes);
        let total_ms = started.elapsed().as_secs_f64() * 1000.0;

        ctx.emit_record(CaptureEntryRecord {
            detail: CaptureEntryDetail {
                summary: CaptureEntrySummary {
                    id: Uuid::new_v4().to_string(),
                    seq_no: ctx.next_seq(),
                    scheme,
                    host,
                    port,
                    method: method.as_str().to_string(),
                    path: path.clone(),
                    query_string,
                    status_code: Some(status.as_u16()),
                    resource_type: classify_resource_type(&resp_ct, &path),
                    content_type: resp_ct,
                    tls_state,
                    is_replay: false,
                    intercepted_phase,
                    error_code: None,
                    request_size: req_size,
                    response_size: final_bytes.len() as u64,
                    duration_ms: total_ms,
                    started_at_ms,
                    req_truncated,
                    resp_truncated,
                    is_binary: resp_is_b64,
                    matched_rule: matched_rule_label,
                    ws_frame_count: 0,
                },
                reason,
                protocol: "HTTP/1.1".to_string(),
                client_addr: client_addr.to_string(),
                remote_ip,
                upstream_proxy_used: upstream_proxy,
                timing: CaptureTiming {
                    dns_ms,
                    tcp_ms,
                    tls_ms,
                    ttfb_ms,
                    download_ms: dl_ms,
                    total_ms,
                },
                request_headers: req_headers_final,
                response_headers: resp_headers.clone(),
                request_body_preview: req_preview.text,
                response_body_preview: resp_preview.text,
                request_body_is_base64: req_is_b64,
                response_body_is_base64: resp_is_b64,
                error_message: None,
                ws_frames: Vec::new(),
            },
            request_body_blob: req_preview.bytes,
            response_body_blob: resp_preview.bytes,
        });

        let mut builder = Response::builder().status(status);
        for (k, v) in &resp_headers {
            if let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v),
            ) {
                builder = builder.header(hn, hv);
            }
        }
        return builder
            .body(full_box_body(Bytes::from(final_bytes)))
            .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())));
    }

    // 4. Normal zero-buffering streaming passthrough with bounded tee sampling + optional throttling
    let (stream_tx, stream_rx) = mpsc::channel::<Result<Frame<Bytes>, hyper::Error>>(32);
    let preview_limit = settings.body_preview_max_bytes;
    let ctx_stream = Arc::clone(&ctx);
    let scheme_owned = scheme;
    let method_owned = method.as_str().to_string();
    let resp_headers_owned = resp_headers.clone();
    let status_u16 = status.as_u16();
    let dl_start = Instant::now();

    let mut incoming_body = resp.into_body();
    tokio::spawn(async move {
        let mut sampled = Vec::new();
        let mut total_resp_bytes: u64 = 0;
        let mut resp_truncated = false;

        while let Some(frame_res) = incoming_body.frame().await {
            match frame_res {
                Ok(frame) => {
                    let mut frame_len = 0usize;
                    if let Some(data) = frame.data_ref() {
                        frame_len = data.len();
                        total_resp_bytes += data.len() as u64;
                        if sampled.len() < preview_limit {
                            let remain = preview_limit - sampled.len();
                            if data.len() <= remain {
                                sampled.extend_from_slice(data);
                            } else {
                                sampled.extend_from_slice(&data[..remain]);
                                resp_truncated = true;
                            }
                        } else if !data.is_empty() {
                            resp_truncated = true;
                        }
                    }
                    if throttle_down_kbps > 0 && frame_len > 0 {
                        throttle_sleep_for_bytes(frame_len, throttle_down_kbps).await;
                    }
                    if stream_tx.send(Ok(frame)).await.is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = stream_tx.send(Err(err)).await;
                    break;
                }
            }
        }

        let dl_ms = dl_start.elapsed().as_secs_f64() * 1000.0;
        let total_ms = started.elapsed().as_secs_f64() * 1000.0;
        let preview_bytes = if !resp_truncated {
            decompress_preview_bounded(&sampled, &content_encoding, preview_limit)
        } else {
            sampled
        };
        let (req_preview, req_is_b64) = preview_bytes_for_storage(&req_body_bytes, preview_limit);
        let (resp_preview, resp_is_b64) = preview_bytes_for_storage(&preview_bytes, preview_limit);

        ctx_stream.emit_record(CaptureEntryRecord {
            detail: CaptureEntryDetail {
                summary: CaptureEntrySummary {
                    id: Uuid::new_v4().to_string(),
                    seq_no: ctx_stream.next_seq(),
                    scheme: scheme_owned,
                    host,
                    port,
                    method: method_owned,
                    path: path.clone(),
                    query_string,
                    status_code: Some(status_u16),
                    resource_type: classify_resource_type(&resp_ct_initial, &path),
                    content_type: resp_ct_initial,
                    tls_state,
                    is_replay: false,
                    intercepted_phase,
                    error_code: None,
                    request_size: req_size,
                    response_size: total_resp_bytes,
                    duration_ms: total_ms,
                    started_at_ms,
                    req_truncated,
                    resp_truncated,
                    is_binary: resp_is_b64,
                    matched_rule: matched_rule_label,
                    ws_frame_count: 0,
                },
                reason,
                protocol: "HTTP/1.1".to_string(),
                client_addr: client_addr.to_string(),
                remote_ip,
                upstream_proxy_used: upstream_proxy,
                timing: CaptureTiming {
                    dns_ms,
                    tcp_ms,
                    tls_ms,
                    ttfb_ms,
                    download_ms: dl_ms,
                    total_ms,
                },
                request_headers: req_headers_final,
                response_headers: resp_headers_owned,
                request_body_preview: req_preview.text,
                response_body_preview: resp_preview.text,
                request_body_is_base64: req_is_b64,
                response_body_is_base64: resp_is_b64,
                error_message: None,
                ws_frames: Vec::new(),
            },
            request_body_blob: req_preview.bytes,
            response_body_blob: resp_preview.bytes,
        });
    });

    let mut builder = Response::builder().status(status);
    for (k, v) in &resp_headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "transfer-encoding" | "proxy-connection" | "keep-alive" | "connection" | "te"
        ) {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
        .body(StreamingBody { rx: stream_rx }.boxed())
        .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())))
}

#[allow(clippy::too_many_arguments)]
async fn handle_websocket_upgrade(
    req: Request<Incoming>,
    client_addr: SocketAddr,
    ctx: Arc<ProxySharedContext>,
    scheme: &str,
    host: &str,
    port: u16,
    path: &str,
    query_string: &str,
    tls_state: TlsCaptureState,
    started: Instant,
    started_at_ms: i64,
) -> Response<ProxyBoxBody> {
    let ws_scheme = if scheme == "https" { "wss" } else { "ws" };
    let req_headers_btree = header_map_to_btree(req.headers());
    let path_and_query = if query_string.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{query_string}")
    };
    let upstream_proxy = ctx.active_upstream_proxy();
    let (tcp_stream, remote_ip, dns_ms, tcp_ms) = match connect_tcp_or_tunnel_for_scheme(
        scheme,
        host,
        port,
        upstream_proxy.as_deref(),
        &ctx.vault,
    )
    .await
    {
        Ok(val) => val,
        Err((code, msg)) => {
            emit_error_entry(
                &ctx,
                ws_scheme,
                host,
                port,
                "GET",
                path,
                client_addr,
                tls_state,
                &code,
                &msg,
                started_at_ms,
                started.elapsed().as_secs_f64() * 1000.0,
            );
            return build_error_response(StatusCode::BAD_GATEWAY, &code, &msg);
        }
    };

    let safe_pq = path_and_query.replace(['\r', '\n'], "");
    let mut raw_req = format!("GET {safe_pq} HTTP/1.1\r\n");
    for (k, v) in &req_headers_btree {
        if k.eq_ignore_ascii_case(CAPTURE_HOP_HEADER)
            || k.contains('\r')
            || k.contains('\n')
            || v.contains('\r')
            || v.contains('\n')
        {
            continue;
        }
        raw_req.push_str(&format!("{k}: {v}\r\n"));
    }
    raw_req.push_str("\r\n");

    let client_upgrade = hyper::upgrade::on(req);
    let host_owned = host.to_string();
    let path_owned = path.to_string();
    let query_owned = query_string.to_string();
    let ctx_ws = Arc::clone(&ctx);
    let ws_scheme_owned = ws_scheme.to_string();
    let allow_insecure = ctx.snapshot_settings().allow_insecure_upstream;

    if scheme == "https" {
        let connector = build_upstream_tls_connector(allow_insecure);
        let Ok(sni) = parse_server_name(host) else {
            return build_error_response(
                StatusCode::BAD_GATEWAY,
                "capture.invalid_tls_host",
                "Invalid TLS host",
            );
        };
        let Ok(mut upstream_tls) = connector.connect(sni, tcp_stream).await else {
            return build_error_response(
                StatusCode::BAD_GATEWAY,
                "capture.upstream_tls_failed",
                "WebSocket TLS failed",
            );
        };
        let _ = upstream_tls.write_all(raw_req.as_bytes()).await;
        let Ok((head_bytes, leftover)) = read_http_response_head(&mut upstream_tls).await else {
            return build_error_response(
                StatusCode::BAD_GATEWAY,
                "capture.upstream_failed",
                "WebSocket handshake failed",
            );
        };
        let (status, reason, resp_headers) = parse_raw_response_head(&head_bytes);
        if status == StatusCode::SWITCHING_PROTOCOLS {
            tokio::spawn(async move {
                if let Ok(upgraded) = client_upgrade.await {
                    let client_io = TokioIo::new(upgraded);
                    let (req_b, resp_b, ws_frames) =
                        relay_ws_with_frame_tap(client_io, upstream_tls, leftover).await;
                    emit_ws_record(
                        ctx_ws,
                        ws_scheme_owned,
                        host_owned,
                        port,
                        path_owned,
                        query_owned,
                        status.as_u16(),
                        reason,
                        client_addr,
                        remote_ip,
                        upstream_proxy,
                        tls_state,
                        dns_ms,
                        tcp_ms,
                        started,
                        started_at_ms,
                        req_b,
                        resp_b,
                        req_headers_btree,
                        resp_headers,
                        ws_frames,
                    );
                }
            });
            return build_raw_upgrade_response(status, &head_bytes);
        }
        return build_error_response(status, "capture.ws_rejected", &reason);
    }

    let mut upstream_tcp = tcp_stream;
    let _ = upstream_tcp.write_all(raw_req.as_bytes()).await;
    let Ok((head_bytes, leftover)) = read_http_response_head(&mut upstream_tcp).await else {
        return build_error_response(
            StatusCode::BAD_GATEWAY,
            "capture.upstream_failed",
            "WebSocket handshake failed",
        );
    };
    let (status, reason, resp_headers) = parse_raw_response_head(&head_bytes);
    if status == StatusCode::SWITCHING_PROTOCOLS {
        tokio::spawn(async move {
            if let Ok(upgraded) = client_upgrade.await {
                let client_io = TokioIo::new(upgraded);
                let (req_b, resp_b, ws_frames) =
                    relay_ws_with_frame_tap(client_io, upstream_tcp, leftover).await;
                emit_ws_record(
                    ctx_ws,
                    ws_scheme_owned,
                    host_owned,
                    port,
                    path_owned,
                    query_owned,
                    status.as_u16(),
                    reason,
                    client_addr,
                    remote_ip,
                    upstream_proxy,
                    tls_state,
                    dns_ms,
                    tcp_ms,
                    started,
                    started_at_ms,
                    req_b,
                    resp_b,
                    req_headers_btree,
                    resp_headers,
                    ws_frames,
                );
            }
        });
        return build_raw_upgrade_response(status, &head_bytes);
    }
    build_error_response(status, "capture.ws_rejected", &reason)
}

async fn relay_ws_with_frame_tap<C, U>(
    client: C,
    upstream: U,
    leftover: Vec<u8>,
) -> (u64, u64, Vec<CapturedWsFrame>)
where
    C: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut c_rd, mut c_wr) = tokio::io::split(client);
    let (mut u_rd, mut u_wr) = tokio::io::split(upstream);
    let mut c_parser = WsFrameParser::new("send");
    let mut s_parser = WsFrameParser::new("recv");
    let mut frames: Vec<CapturedWsFrame> = Vec::new();
    let mut next_seq = 0u64;
    let mut req_bytes = 0u64;
    let mut resp_bytes = 0u64;

    if !leftover.is_empty() {
        let _ = c_wr.write_all(&leftover).await;
        resp_bytes += leftover.len() as u64;
        s_parser.push(&leftover, &mut frames, &mut next_seq);
    }

    let mut c_buf = [0u8; 8192];
    let mut u_buf = [0u8; 8192];
    let mut c_done = false;
    let mut u_done = false;

    while !(c_done && u_done) {
        tokio::select! {
            res = c_rd.read(&mut c_buf), if !c_done => {
                match res {
                    Ok(0) | Err(_) => {
                        c_done = true;
                        let _ = u_wr.shutdown().await;
                    }
                    Ok(n) => {
                        req_bytes += n as u64;
                        c_parser.push(&c_buf[..n], &mut frames, &mut next_seq);
                        if u_wr.write_all(&c_buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
            res = u_rd.read(&mut u_buf), if !u_done => {
                match res {
                    Ok(0) | Err(_) => {
                        u_done = true;
                        let _ = c_wr.shutdown().await;
                    }
                    Ok(n) => {
                        resp_bytes += n as u64;
                        s_parser.push(&u_buf[..n], &mut frames, &mut next_seq);
                        if c_wr.write_all(&u_buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }

    (req_bytes, resp_bytes, frames)
}

async fn throttle_sleep_for_bytes(len: usize, kbps: u64) {
    if len == 0 || kbps == 0 {
        return;
    }
    let bytes_per_sec = (kbps as f64) * 1024.0;
    let secs = (len as f64 / bytes_per_sec).min(2.0);
    if secs > 0.001 {
        tokio::time::sleep(Duration::from_secs_f64(secs)).await;
    }
}

fn rewrite_kind_badge(kind: RewriteRuleKind) -> &'static str {
    match kind {
        RewriteRuleKind::MapLocalMock => "Mock",
        RewriteRuleKind::MapLocalFile => "File",
        RewriteRuleKind::MapRemote => "Remote",
        RewriteRuleKind::Rewrite => "Rewrite",
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_ws_record(
    ctx: Arc<ProxySharedContext>,
    scheme: String,
    host: String,
    port: u16,
    path: String,
    query_string: String,
    status_code: u16,
    reason: String,
    client_addr: SocketAddr,
    remote_ip: String,
    upstream_proxy_used: Option<String>,
    tls_state: TlsCaptureState,
    dns_ms: f64,
    tcp_ms: f64,
    started: Instant,
    started_at_ms: i64,
    req_bytes: u64,
    resp_bytes: u64,
    request_headers: BTreeMap<String, String>,
    response_headers: BTreeMap<String, String>,
    ws_frames: Vec<CapturedWsFrame>,
) {
    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let ws_frame_count = ws_frames.len();
    ctx.emit_record(CaptureEntryRecord {
        detail: CaptureEntryDetail {
            summary: CaptureEntrySummary {
                id: Uuid::new_v4().to_string(),
                seq_no: ctx.next_seq(),
                scheme,
                host,
                port,
                method: "GET".to_string(),
                path,
                query_string,
                status_code: Some(status_code),
                content_type: "websocket".to_string(),
                resource_type: "ws".to_string(),
                tls_state,
                is_replay: false,
                intercepted_phase: None,
                error_code: None,
                request_size: req_bytes,
                response_size: resp_bytes,
                duration_ms: total_ms,
                started_at_ms,
                req_truncated: false,
                resp_truncated: false,
                is_binary: true,
                matched_rule: None,
                ws_frame_count,
            },
            reason,
            protocol: "HTTP/1.1".to_string(),
            client_addr: client_addr.to_string(),
            remote_ip,
            upstream_proxy_used,
            timing: CaptureTiming {
                dns_ms,
                tcp_ms,
                total_ms,
                ..Default::default()
            },
            request_headers,
            response_headers,
            request_body_preview: String::new(),
            response_body_preview: String::new(),
            request_body_is_base64: false,
            response_body_is_base64: false,
            error_message: None,
            ws_frames,
        },
        request_body_blob: Vec::new(),
        response_body_blob: Vec::new(),
    });
}

fn build_raw_upgrade_response(status: StatusCode, head_bytes: &[u8]) -> Response<ProxyBoxBody> {
    let (_, _, headers) = parse_raw_response_head(head_bytes);
    let mut builder = Response::builder().status(status);
    for (k, v) in headers {
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
        .body(full_box_body(Bytes::new()))
        .unwrap_or_else(|_| Response::new(full_box_body(Bytes::new())))
}

async fn read_http_response_head<S: AsyncReadExt + Unpin>(
    stream: &mut S,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(1024);
    let mut temp = [0u8; 1024];
    loop {
        let n = stream
            .read(&mut temp)
            .await
            .map_err(|e| format!("read head failed: {e}"))?;
        if n == 0 {
            return Err("EOF before HTTP response headers".to_string());
        }
        buf.extend_from_slice(&temp[..n]);
        if let Some(pos) = find_double_crlf(&buf) {
            let split = pos + 4;
            let leftover = buf.split_off(split);
            return Ok((buf, leftover));
        }
        if buf.len() > 64 * 1024 {
            return Err("HTTP response headers exceeded 64 KB".to_string());
        }
    }
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_raw_response_head(head: &[u8]) -> (StatusCode, String, BTreeMap<String, String>) {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.lines();
    let status_line = lines.next().unwrap_or("HTTP/1.1 502 Bad Gateway");
    let mut parts = status_line.splitn(3, ' ');
    let _ = parts.next();
    let status = parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .and_then(|c| StatusCode::from_u16(c).ok())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let reason = parts.next().unwrap_or("").trim().to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    (status, reason, headers)
}

async fn send_hyper_http1<S>(
    io: TokioIo<S>,
    req: Request<ProxyBoxBody>,
) -> Result<Response<Incoming>, String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, conn) = hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .title_case_headers(true)
        .handshake(io)
        .await
        .map_err(|e| format!("Upstream HTTP handshake failed: {e}"))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    sender
        .send_request(req)
        .await
        .map_err(|e| format!("Upstream HTTP request failed: {e}"))
}

async fn connect_tcp_or_tunnel_for_scheme(
    scheme: &str,
    host: &str,
    port: u16,
    upstream_proxy: Option<&str>,
    vault: &KeyringVault,
) -> Result<(TcpStream, String, f64, f64), (String, String)> {
    if scheme == "https" {
        connect_tcp_or_tunnel(host, port, upstream_proxy, vault).await
    } else if let Some(proxy_url) = upstream_proxy {
        let parsed = Url::parse(proxy_url).map_err(|e| {
            (
                "capture.upstream_proxy_failed".to_string(),
                format!("Invalid upstream proxy URL: {e}"),
            )
        })?;
        let phost = parsed.host_str().unwrap_or("127.0.0.1");
        let pport = parsed.port_or_known_default().unwrap_or(8080);
        connect_tcp_raw(phost, pport, "capture.upstream_proxy_failed").await
    } else {
        connect_tcp_raw(host, port, "capture.upstream_failed").await
    }
}

async fn connect_tcp_or_tunnel(
    host: &str,
    port: u16,
    upstream_proxy: Option<&str>,
    vault: &KeyringVault,
) -> Result<(TcpStream, String, f64, f64), (String, String)> {
    let Some(proxy_url) = upstream_proxy else {
        return connect_tcp_raw(host, port, "capture.upstream_failed").await;
    };
    let parsed = Url::parse(proxy_url).map_err(|e| {
        (
            "capture.upstream_proxy_failed".to_string(),
            format!("Invalid upstream proxy URL: {e}"),
        )
    })?;
    let phost = parsed.host_str().unwrap_or("127.0.0.1");
    let pport = parsed.port_or_known_default().unwrap_or(8080);
    let (mut stream, remote_ip, dns_ms, tcp_ms) =
        connect_tcp_raw(phost, pport, "capture.upstream_proxy_failed").await?;

    let mut connect_req = format!(
        "CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{CAPTURE_HOP_HEADER}: 1\r\n"
    );
    if let Some(auth_hdr) = build_upstream_proxy_auth_header(vault) {
        connect_req.push_str(&format!("Proxy-Authorization: {auth_hdr}\r\n"));
    }
    connect_req.push_str("\r\n");

    stream
        .write_all(connect_req.as_bytes())
        .await
        .map_err(|e| {
            (
                "capture.upstream_proxy_failed".to_string(),
                format!("Failed sending CONNECT to upstream proxy: {e}"),
            )
        })?;
    let (head, _) = read_http_response_head(&mut stream).await.map_err(|e| {
        (
            "capture.upstream_proxy_failed".to_string(),
            format!("Upstream proxy CONNECT failed: {e}"),
        )
    })?;
    let (status, reason, _) = parse_raw_response_head(&head);
    if !status.is_success() {
        return Err((
            "capture.upstream_proxy_failed".to_string(),
            format!(
                "Upstream proxy rejected CONNECT ({}): {reason}",
                status.as_u16()
            ),
        ));
    }
    Ok((stream, remote_ip, dns_ms, tcp_ms))
}

async fn connect_tcp_raw(
    host: &str,
    port: u16,
    err_code: &str,
) -> Result<(TcpStream, String, f64, f64), (String, String)> {
    let dns_start = Instant::now();
    let addr = if let Ok(ip) = host.parse::<IpAddr>() {
        SocketAddr::new(ip, port)
    } else {
        let mut addrs = tokio::net::lookup_host((host, port)).await.map_err(|e| {
            (
                err_code.to_string(),
                format!("DNS lookup failed for {host}:{port}: {e}"),
            )
        })?;
        addrs.next().ok_or_else(|| {
            (
                err_code.to_string(),
                format!("DNS returned no addresses for {host}:{port}"),
            )
        })?
    };
    let dns_ms = dns_start.elapsed().as_secs_f64() * 1000.0;

    let tcp_start = Instant::now();
    let stream = tokio::time::timeout(Duration::from_secs(15), TcpStream::connect(addr))
        .await
        .map_err(|_| {
            (
                err_code.to_string(),
                format!("TCP connect timeout for {addr}"),
            )
        })?
        .map_err(|e| {
            (
                err_code.to_string(),
                format!("TCP connect failed for {addr}: {e}"),
            )
        })?;
    let tcp_ms = tcp_start.elapsed().as_secs_f64() * 1000.0;
    Ok((stream, addr.ip().to_string(), dns_ms, tcp_ms))
}

fn build_upstream_proxy_auth_header(vault: &KeyringVault) -> Option<String> {
    let cred = vault
        .resolve_secret_ref(&format!("{UPSTREAM_PROXY_SECRET_SCOPE}/auth"))
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())?;
    Some(format!("Basic {}", BASE64_STD.encode(cred.as_bytes())))
}

#[derive(Debug)]
struct InsecureUpstreamVerifier(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for InsecureUpstreamVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn build_upstream_tls_connector(allow_insecure: bool) -> TlsConnector {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut cfg = if allow_insecure {
        ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .expect("safe TLS versions")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(InsecureUpstreamVerifier(provider)))
            .with_no_client_auth()
    } else {
        let mut root_store = RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("safe TLS versions")
            .with_root_certificates(root_store)
            .with_no_client_auth()
    };
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(cfg))
}

fn parse_server_name(host: &str) -> Result<ServerName<'static>, String> {
    let norm = normalize_host(host);
    ServerName::try_from(norm.clone()).map_err(|e| format!("Invalid server name {norm}: {e}"))
}

async fn read_incoming_bounded(mut body: Incoming, max_bytes: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    while let Some(frame_res) = body.frame().await {
        match frame_res {
            Ok(frame) => {
                if let Some(chunk) = frame.data_ref() {
                    if out.len() < max_bytes {
                        let remain = max_bytes - out.len();
                        if chunk.len() <= remain {
                            out.extend_from_slice(chunk);
                        } else {
                            out.extend_from_slice(&chunk[..remain]);
                            truncated = true;
                            break;
                        }
                    } else if !chunk.is_empty() {
                        truncated = true;
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

/// Decompresses `gzip` / `deflate` / `br` preview bytes with a strict output size cap (anti-bomb).
#[must_use]
pub fn decompress_preview_bounded(raw: &[u8], content_encoding: &str, max_bytes: usize) -> Vec<u8> {
    let enc = content_encoding
        .split(',')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mut out = Vec::new();
    let cap = max_bytes as u64;
    let ok = match enc.as_str() {
        "gzip" | "x-gzip" => flate2::read::GzDecoder::new(raw)
            .take(cap)
            .read_to_end(&mut out)
            .is_ok(),
        "deflate" => {
            if flate2::read::ZlibDecoder::new(raw)
                .take(cap)
                .read_to_end(&mut out)
                .is_ok()
            {
                true
            } else {
                out.clear();
                flate2::read::DeflateDecoder::new(raw)
                    .take(cap)
                    .read_to_end(&mut out)
                    .is_ok()
            }
        }
        "br" => brotli::Decompressor::new(raw, 4096)
            .take(cap)
            .read_to_end(&mut out)
            .is_ok(),
        _ => return raw.to_vec(),
    };
    if ok && !out.is_empty() {
        out
    } else {
        raw.to_vec()
    }
}

struct StoredPreview {
    bytes: Vec<u8>,
    text: String,
}

fn preview_bytes_for_storage(raw: &[u8], max_bytes: usize) -> (StoredPreview, bool) {
    let slice = if raw.len() > max_bytes {
        &raw[..max_bytes]
    } else {
        raw
    };
    match std::str::from_utf8(slice) {
        Ok(s) => (
            StoredPreview {
                bytes: slice.to_vec(),
                text: s.to_string(),
            },
            false,
        ),
        Err(_) => (
            StoredPreview {
                bytes: slice.to_vec(),
                text: BASE64_STD.encode(slice),
            },
            true,
        ),
    }
}

fn bytes_to_editable_text(raw: &[u8]) -> (String, bool) {
    match std::str::from_utf8(raw) {
        Ok(s) => (s.to_string(), false),
        Err(_) => (BASE64_STD.encode(raw), true),
    }
}

fn decode_resolution_body(text: Option<&str>, is_base64: bool) -> Vec<u8> {
    let Some(t) = text else {
        return Vec::new();
    };
    if is_base64 {
        BASE64_STD.decode(t.trim()).unwrap_or_default()
    } else {
        t.as_bytes().to_vec()
    }
}

fn header_map_to_btree(headers: &http::HeaderMap) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (k, v) in headers {
        if let Ok(val) = v.to_str() {
            map.insert(k.to_string(), val.to_string());
        }
    }
    map
}

fn lookup_header_ci(headers: &BTreeMap<String, String>, name: &str) -> Option<String> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.clone())
}

fn parse_authority_host_port(authority: &str, default_port: u16) -> (String, u16) {
    let trimmed = authority.trim();
    if trimmed.starts_with('[') {
        if let Some(end) = trimmed.find(']') {
            let host = trimmed[1..end].to_string();
            let rest = &trimmed[end + 1..];
            let port = rest
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(default_port);
            return (host, port);
        }
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.to_string(), port);
        }
    }
    (trimmed.to_string(), default_port)
}

fn split_path_and_query(pq: &str) -> (String, String) {
    match pq.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (pq.to_string(), String::new()),
    }
}

fn build_url(scheme: &str, host: &str, port: u16, path_and_query: &str) -> String {
    let is_default = (scheme == "https" && port == 443) || (scheme == "http" && port == 80);
    let authority = if host.contains(':') {
        if is_default {
            format!("[{host}]")
        } else {
            format!("[{host}]:{port}")
        }
    } else if is_default {
        host.to_string()
    } else {
        format!("{host}:{port}")
    };
    format!("{scheme}://{authority}{path_and_query}")
}

fn is_loopback_str(host: &str) -> bool {
    let norm = normalize_host(host);
    norm == "127.0.0.1" || norm == "localhost" || norm == "::1"
}

#[allow(clippy::too_many_arguments)]
fn emit_error_entry(
    ctx: &ProxySharedContext,
    scheme: &str,
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    client_addr: SocketAddr,
    tls_state: TlsCaptureState,
    error_code: &str,
    error_message: &str,
    started_at_ms: i64,
    duration_ms: f64,
) {
    ctx.emit_record(CaptureEntryRecord {
        detail: CaptureEntryDetail {
            summary: CaptureEntrySummary {
                id: Uuid::new_v4().to_string(),
                seq_no: ctx.next_seq(),
                scheme: scheme.to_string(),
                host: host.to_string(),
                port,
                method: method.to_string(),
                path: path.to_string(),
                query_string: String::new(),
                status_code: None,
                content_type: String::new(),
                resource_type: "other".to_string(),
                tls_state,
                is_replay: false,
                intercepted_phase: None,
                error_code: Some(error_code.to_string()),
                request_size: 0,
                response_size: 0,
                duration_ms,
                started_at_ms,
                req_truncated: false,
                resp_truncated: false,
                is_binary: false,
                matched_rule: None,
                ws_frame_count: 0,
            },
            reason: String::new(),
            protocol: "HTTP/1.1".to_string(),
            client_addr: client_addr.to_string(),
            remote_ip: String::new(),
            upstream_proxy_used: ctx.active_upstream_proxy(),
            timing: CaptureTiming {
                total_ms: duration_ms,
                ..Default::default()
            },
            request_headers: BTreeMap::new(),
            response_headers: BTreeMap::new(),
            request_body_preview: String::new(),
            response_body_preview: String::new(),
            request_body_is_base64: false,
            response_body_is_base64: false,
            error_message: Some(error_message.to_string()),
            ws_frames: Vec::new(),
        },
        request_body_blob: Vec::new(),
        response_body_blob: Vec::new(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::types::InterceptResolution;
    use crate::keyring::KeyringBackendMode;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn decompress_preview_handles_gzip_and_caps_output() {
        let payload = "hello simmock ".repeat(200);
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(payload.as_bytes()).unwrap();
        let gz = encoder.finish().unwrap();

        let full = decompress_preview_bounded(&gz, "gzip", 10_000);
        assert_eq!(String::from_utf8(full).unwrap(), payload);

        let capped = decompress_preview_bounded(&gz, "gzip", 64);
        assert_eq!(capped.len(), 64);
    }

    #[test]
    fn parse_authority_supports_ipv4_ipv6_and_default_ports() {
        assert_eq!(
            parse_authority_host_port("example.com", 443),
            ("example.com".to_string(), 443)
        );
        assert_eq!(
            parse_authority_host_port("api.test:8443", 443),
            ("api.test".to_string(), 8443)
        );
        assert_eq!(
            parse_authority_host_port("[::1]:9000", 80),
            ("::1".to_string(), 9000)
        );
    }

    async fn spawn_echo_upstream() -> (u16, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(|req: Request<Incoming>| async move {
                        let method = req.method().as_str().to_string();
                        let uri = req.uri().to_string();
                        let custom_hdr = req
                            .headers()
                            .get("x-edited-req")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let body = req
                            .into_body()
                            .collect()
                            .await
                            .map(|b| String::from_utf8_lossy(&b.to_bytes()).to_string())
                            .unwrap_or_default();
                        let payload = serde_json::json!({
                            "method": method,
                            "uri": uri,
                            "x_edited_req": custom_hdr,
                            "body": body,
                            "price": 100
                        })
                        .to_string();
                        Ok::<_, Infallible>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .header("content-length", payload.len().to_string())
                                .body(Full::new(Bytes::from(payload)))
                                .unwrap(),
                        )
                    });
                    let _ = server_http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        (port, task)
    }

    fn make_test_shared_context() -> (Arc<ProxySharedContext>, mpsc::Receiver<CaptureEntryRecord>) {
        let tmp_dir = std::env::temp_dir().join(format!("simmock-bp-e2e-{}", Uuid::new_v4()));
        let ca = Arc::new(MitmCaManager::with_data_dir(&tmp_dir));
        let (record_tx, record_rx) = mpsc::channel(64);
        let settings = CaptureSettings {
            capture_loopback: true,
            upstream_proxy_mode: UpstreamProxyMode::Direct,
            ..Default::default()
        };
        let ctx = Arc::new(ProxySharedContext {
            settings: RwLock::new(settings),
            detected_upstream_proxy: RwLock::new(None),
            recording_paused: AtomicBool::new(false),
            total_captured: AtomicU64::new(0),
            dropped_samples: AtomicU64::new(0),
            next_seq_no: AtomicI64::new(0),
            ca,
            breakpoints: Arc::new(BreakpointEngine::new()),
            rewrite_engine: Arc::new(RewriteEngine::new()),
            vault: KeyringVault::new(tmp_dir, KeyringBackendMode::EncryptedFileOnly),
            record_tx,
            on_intercept_event: Arc::new(|_, _| {}),
            bound_port: AtomicU64::new(0),
            ca_trust_state: RwLock::new(CaTrustState::NotExported),
            spki_browser_launched: AtomicBool::new(false),
        });
        (ctx, record_rx)
    }

    async fn send_via_proxy(
        proxy_port: u16,
        method: &str,
        url: &str,
        body: &str,
    ) -> (u16, BTreeMap<String, String>, String) {
        let stream = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let req = Request::builder()
            .method(method)
            .uri(url)
            .header("host", "127.0.0.1")
            .header("content-type", "application/json")
            .header("content-length", body.len().to_string())
            .body(full_box_body(Bytes::from(body.to_owned())))
            .unwrap();
        let resp = send_hyper_http1(TokioIo::new(stream), req).await.unwrap();
        let code = resp.status().as_u16();
        let headers = header_map_to_btree(resp.headers());
        let resp_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (code, headers, String::from_utf8_lossy(&resp_bytes).to_string())
    }

    #[tokio::test]
    async fn e2e_global_request_and_response_intercept_edit_and_release() {
        let (upstream_port, upstream_task) = spawn_echo_upstream().await;
        let (ctx, _rx) = make_test_shared_context();
        let server = ProxyServerHandle::start("127.0.0.1", 0, Arc::clone(&ctx))
            .await
            .unwrap();
        let proxy_port = server.port();

        // 1. Global request intercept with zero rules: modify query, header, and body.
        ctx.breakpoints.set_intercept_modes(true, false);
        let target = format!("http://127.0.0.1:{upstream_port}/order?amount=10");
        let client_fut = tokio::spawn(async move {
            send_via_proxy(proxy_port, "POST", &target, "{\"amount\":10}").await
        });
        let pending_req = {
            let mut found = None;
            for _ in 0..50 {
                let list = ctx.breakpoints.list_pending();
                if !list.is_empty() {
                    found = Some(list[0].clone());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("request should be suspended by global intercept")
        };
        assert_eq!(pending_req.phase, InterceptPhase::Request);
        let mut edited_headers = pending_req.headers.clone();
        edited_headers.insert("x-edited-req".to_string(), "yes".to_string());
        ctx.breakpoints
            .resolve(
                &pending_req.intercept_id,
                InterceptResolution {
                    action: InterceptAction::Execute,
                    method: Some("POST".to_string()),
                    url: Some(format!("http://127.0.0.1:{upstream_port}/order?amount=99")),
                    status_code: None,
                    reason: None,
                    headers: Some(edited_headers),
                    body_text: Some("{\"amount\":99}".to_string()),
                    body_is_base64: false,
                },
            )
            .unwrap();

        let (code, _hdrs, body) = client_fut.await.unwrap();
        assert_eq!(code, 200);
        let echoed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(echoed["uri"], "/order?amount=99");
        assert_eq!(echoed["x_edited_req"], "yes");
        assert_eq!(echoed["body"], "{\"amount\":99}");

        // 2. Global response intercept: modify status code, header, and JSON body.
        ctx.breakpoints.set_intercept_modes(false, true);
        let target2 = format!("http://127.0.0.1:{upstream_port}/price");
        let client_fut2 = tokio::spawn(async move {
            send_via_proxy(proxy_port, "GET", &target2, "").await
        });
        let pending_resp = {
            let mut found = None;
            for _ in 0..50 {
                let list = ctx.breakpoints.list_pending();
                if !list.is_empty() {
                    found = Some(list[0].clone());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("response should be suspended by global intercept")
        };
        assert_eq!(pending_resp.phase, InterceptPhase::Response);
        assert_eq!(pending_resp.status_code, Some(200));
        let mut resp_hdrs = pending_resp.headers.clone();
        resp_hdrs.insert("x-edited-resp".to_string(), "ok".to_string());
        ctx.breakpoints
            .resolve(
                &pending_resp.intercept_id,
                InterceptResolution {
                    action: InterceptAction::Execute,
                    method: None,
                    url: None,
                    status_code: Some(201),
                    reason: Some("Created".to_string()),
                    headers: Some(resp_hdrs),
                    body_text: Some("{\"price\":1}".to_string()),
                    body_is_base64: false,
                },
            )
            .unwrap();
        let (code2, hdrs2, body2) = client_fut2.await.unwrap();
        assert_eq!(code2, 201);
        assert_eq!(hdrs2.get("x-edited-resp").map(String::as_str), Some("ok"));
        assert_eq!(body2, "{\"price\":1}");

        // 3. RulesOnly scope skips non-matching URLs and intercepts matching URLs.
        ctx.breakpoints.set_scope(crate::capture::types::BreakpointScope::RulesOnly);
        ctx.breakpoints
            .replace_rules(vec![crate::capture::types::CaptureBreakpointRule {
                id: "only-target".to_string(),
                name: "Only Target".to_string(),
                enabled: true,
                url_pattern: "*/hit*".to_string(),
                is_regex: false,
                methods: vec!["GET".to_string()],
                break_request: true,
                break_response: false,
                status_filter: None,
                sort_order: 1,
            }])
            .unwrap();
        ctx.breakpoints.set_intercept_modes(true, false);

        // Non-matching passes through without hanging.
        let bypass_url = format!("http://127.0.0.1:{upstream_port}/miss");
        let (miss_code, _, _) = send_via_proxy(proxy_port, "GET", &bypass_url, "").await;
        assert_eq!(miss_code, 200);
        assert_eq!(ctx.breakpoints.pending_count(), 0);

        // Matching suspends cleanly.
        let hit_url = format!("http://127.0.0.1:{upstream_port}/hit");
        let hit_fut = tokio::spawn(async move {
            send_via_proxy(proxy_port, "GET", &hit_url, "").await
        });
        let pending_hit = {
            let mut found = None;
            for _ in 0..50 {
                let list = ctx.breakpoints.list_pending();
                if !list.is_empty() {
                    found = Some(list[0].clone());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("matching URL should suspend in RulesOnly mode")
        };
        assert_eq!(pending_hit.rule_id, "only-target");
        ctx.breakpoints
            .resolve(
                &pending_hit.intercept_id,
                InterceptResolution {
                    action: InterceptAction::Skip,
                    method: None,
                    url: None,
                    status_code: None,
                    reason: None,
                    headers: None,
                    body_text: None,
                    body_is_base64: false,
                },
            )
            .unwrap();
        let (hit_code, _, _) = hit_fut.await.unwrap();
        assert_eq!(hit_code, 200);

        server.stop().await;
        upstream_task.abort();
    }
}
