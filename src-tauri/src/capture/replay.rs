//! Single and concurrent batch replay engine for captured HTTP/HTTPS requests.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use chrono::Utc;
use reqwest::{Client, Method, Proxy};
use tokio::sync::Semaphore;
use url::Url;
use uuid::Uuid;

use crate::capture::capture_store::CaptureStore;
use crate::capture::proxy_server::CAPTURE_HOP_HEADER;
use crate::capture::types::{
    classify_resource_type, CaptureEntryDetail, CaptureEntryRecord, CaptureEntrySummary,
    CaptureSettings, CaptureTiming, ReplayAdvancedReport, ReplayAdvancedRequest, TlsCaptureState,
};
use crate::error::DesktopHostError;

/// Replays a single captured entry and records the result as a new entry marked `is_replay = true`.
pub async fn replay_single_entry(
    store: &CaptureStore,
    settings: &CaptureSettings,
    capture_proxy_url: Option<&str>,
    upstream_proxy_url: Option<&str>,
    entry_id: &str,
    skip_breakpoints: bool,
    next_seq: impl Fn() -> i64,
) -> Result<(CaptureEntryDetail, CaptureEntryRecord), DesktopHostError> {
    let source = store
        .get_entry_record(entry_id)
        .await?
        .ok_or_else(|| DesktopHostError::not_found("抓包记录", "Capture entry"))?;

    let src_sum = &source.detail.summary;
    let url_str = build_entry_url(src_sum);
    let parsed_url = Url::parse(&url_str).map_err(|err| {
        DesktopHostError::new(
            "capture.invalid_url",
            format!("重放目标 URL 无效：{err}"),
            format!("Invalid replay target URL: {err}"),
        )
    })?;
    let method = Method::from_bytes(src_sum.method.as_bytes()).map_err(|err| {
        DesktopHostError::new(
            "capture.invalid_method",
            format!("重放 HTTP 方法无效：{err}"),
            format!("Invalid replay HTTP method: {err}"),
        )
    })?;

    let mut client_builder = Client::builder()
        .timeout(Duration::from_secs(30))
        .danger_accept_invalid_certs(settings.allow_insecure_upstream);

    if !skip_breakpoints {
        if let Some(proxy_url) = capture_proxy_url {
            if let Ok(proxy) = Proxy::all(proxy_url) {
                client_builder = client_builder.proxy(proxy);
            }
        }
    } else if let Some(up) = upstream_proxy_url {
        if let Ok(proxy) = Proxy::all(up) {
            client_builder = client_builder.proxy(proxy);
        }
    } else {
        client_builder = client_builder.no_proxy();
    }

    let client = client_builder.build().map_err(|err| {
        DesktopHostError::internal(
            format!("创建重放 HTTP 客户端失败：{err}"),
            format!("Failed to build replay HTTP client: {err}"),
        )
    })?;

    let mut req_builder = client.request(method, parsed_url);
    let mut forwarded_headers = BTreeMap::new();
    for (k, v) in &source.detail.request_headers {
        let lower = k.to_ascii_lowercase();
        if lower == "host"
            || lower == "content-length"
            || lower == "transfer-encoding"
            || lower == "accept-encoding"
            || lower == CAPTURE_HOP_HEADER
        {
            continue;
        }
        req_builder = req_builder.header(k.as_str(), v.as_str());
        forwarded_headers.insert(k.clone(), v.clone());
    }
    if skip_breakpoints {
        req_builder = req_builder.header("x-simmock-skip-breakpoints", "1");
    }
    if !source.request_body_blob.is_empty() {
        req_builder = req_builder.body(source.request_body_blob.clone());
    }

    let started_at_ms = Utc::now().timestamp_millis();
    let started = Instant::now();
    let resp_result = req_builder.send().await;

    let (status_code, reason, resp_headers, resp_bytes, error_code, error_message) = match resp_result
    {
        Ok(resp) => {
            let status = resp.status();
            let reason_str = status.canonical_reason().unwrap_or("").to_string();
            let mut hdrs = BTreeMap::new();
            for (k, v) in resp.headers() {
                if let Ok(s) = v.to_str() {
                    hdrs.insert(k.to_string(), s.to_string());
                }
            }
            let bytes = resp.bytes().await.unwrap_or_default().to_vec();
            (Some(status.as_u16()), reason_str, hdrs, bytes, None, None)
        }
        Err(err) => (
            None,
            String::new(),
            BTreeMap::new(),
            Vec::new(),
            Some("capture.replay_failed".to_string()),
            Some(err.to_string()),
        ),
    };

    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let preview_limit = settings.body_preview_max_bytes;
    let resp_truncated = resp_bytes.len() > preview_limit;
    let resp_slice = if resp_truncated {
        &resp_bytes[..preview_limit]
    } else {
        &resp_bytes
    };
    let (resp_preview, resp_is_b64) = match std::str::from_utf8(resp_slice) {
        Ok(s) => (s.to_string(), false),
        Err(_) => (BASE64_STD.encode(resp_slice), true),
    };
    let content_type = resp_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();

    let new_id = Uuid::new_v4().to_string();
    let tls_state = if src_sum.scheme == "https" {
        TlsCaptureState::MitmDecrypted
    } else {
        TlsCaptureState::PlainHttp
    };

    let detail = CaptureEntryDetail {
        summary: CaptureEntrySummary {
            id: new_id,
            seq_no: next_seq(),
            scheme: src_sum.scheme.clone(),
            host: src_sum.host.clone(),
            port: src_sum.port,
            method: src_sum.method.clone(),
            path: src_sum.path.clone(),
            query_string: src_sum.query_string.clone(),
            status_code,
            content_type: content_type.clone(),
            resource_type: classify_resource_type(&content_type, &src_sum.path),
            tls_state,
            is_replay: true,
            intercepted_phase: None,
            error_code,
            request_size: source.request_body_blob.len() as u64,
            response_size: resp_bytes.len() as u64,
            duration_ms: total_ms,
            started_at_ms,
            req_truncated: false,
            resp_truncated,
            is_binary: resp_is_b64,
            matched_rule: None,
            ws_frame_count: 0,
        },
        reason,
        protocol: "HTTP/1.1".to_string(),
        client_addr: "replay".to_string(),
        remote_ip: String::new(),
        upstream_proxy_used: upstream_proxy_url.map(str::to_string),
        timing: CaptureTiming {
            total_ms,
            ttfb_ms: total_ms,
            ..Default::default()
        },
        request_headers: forwarded_headers,
        response_headers: resp_headers,
        request_body_preview: source.detail.request_body_preview.clone(),
        response_body_preview: resp_preview,
        request_body_is_base64: source.detail.request_body_is_base64,
        response_body_is_base64: resp_is_b64,
        error_message,
        ws_frames: Vec::new(),
    };

    let record = CaptureEntryRecord {
        detail: detail.clone(),
        request_body_blob: source.request_body_blob,
        response_body_blob: resp_slice.to_vec(),
    };
    Ok((detail, record))
}

/// Runs concurrent batch replay respecting `count (1..=100)`, `concurrency (1..=10)`, and `interval_ms`.
pub async fn replay_advanced(
    store: CaptureStore,
    settings: CaptureSettings,
    capture_proxy_url: Option<String>,
    upstream_proxy_url: Option<String>,
    req: ReplayAdvancedRequest,
    next_seq: Arc<dyn Fn() -> i64 + Send + Sync>,
    on_record: Arc<dyn Fn(CaptureEntryRecord) + Send + Sync>,
) -> Result<ReplayAdvancedReport, DesktopHostError> {
    if !(1..=100).contains(&req.count) {
        return Err(DesktopHostError::invalid_input(
            "高级重放次数必须在 1–100 之间",
            "Advanced replay count must be between 1 and 100",
        ));
    }
    if !(1..=10).contains(&req.concurrency) {
        return Err(DesktopHostError::invalid_input(
            "高级重放并发数必须在 1–10 之间",
            "Advanced replay concurrency must be between 1 and 10",
        ));
    }
    if req.interval_ms > 10_000 {
        return Err(DesktopHostError::invalid_input(
            "高级重放间隔不能超过 10000 ms",
            "Advanced replay interval must not exceed 10000 ms",
        ));
    }

    let sem = Arc::new(Semaphore::new(req.concurrency));
    let mut handles = Vec::with_capacity(req.count);
    for idx in 0..req.count {
        if idx > 0 && req.interval_ms > 0 {
            tokio::time::sleep(Duration::from_millis(req.interval_ms)).await;
        }
        let permit = sem.clone().acquire_owned().await.map_err(|_| {
            DesktopHostError::internal("重放信号量已关闭", "Replay semaphore closed")
        })?;
        let store_c = store.clone();
        let settings_c = settings.clone();
        let cap_proxy_c = capture_proxy_url.clone();
        let up_proxy_c = upstream_proxy_url.clone();
        let entry_id_c = req.entry_id.clone();
        let skip_bp = req.skip_breakpoints;
        let next_seq_c = Arc::clone(&next_seq);
        let on_record_c = Arc::clone(&on_record);

        handles.push(tokio::spawn(async move {
            let _permit = permit;
            let res = replay_single_entry(
                &store_c,
                &settings_c,
                cap_proxy_c.as_deref(),
                up_proxy_c.as_deref(),
                &entry_id_c,
                skip_bp,
                || next_seq_c(),
            )
            .await;
            if let Ok((ref detail, ref rec)) = res {
                on_record_c(rec.clone());
                return Ok(detail.clone());
            }
            Err(res.unwrap_err())
        }));
    }

    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut latencies = Vec::with_capacity(req.count);
    let mut entry_ids = Vec::with_capacity(req.count);

    for handle in handles {
        match handle.await {
            Ok(Ok(detail)) => {
                latencies.push(detail.summary.duration_ms);
                entry_ids.push(detail.summary.id);
                if detail.summary.error_code.is_none()
                    && matches!(detail.summary.status_code, Some(100..=399))
                {
                    succeeded += 1;
                } else {
                    failed += 1;
                }
            }
            _ => {
                failed += 1;
            }
        }
    }

    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let min_ms = latencies.first().copied().unwrap_or(0.0);
    let max_ms = latencies.last().copied().unwrap_or(0.0);
    let avg_ms = if latencies.is_empty() {
        0.0
    } else {
        latencies.iter().sum::<f64>() / latencies.len() as f64
    };
    let p95_ms = if latencies.is_empty() {
        0.0
    } else {
        let idx = ((latencies.len() as f64 * 0.95).ceil() as usize)
            .saturating_sub(1)
            .min(latencies.len() - 1);
        latencies[idx]
    };

    Ok(ReplayAdvancedReport {
        total: req.count,
        succeeded,
        failed,
        min_ms,
        avg_ms,
        p95_ms,
        max_ms,
        entry_ids,
    })
}

fn build_entry_url(s: &CaptureEntrySummary) -> String {
    let default_port = (s.scheme == "https" && s.port == 443) || (s.scheme == "http" && s.port == 80);
    let authority = if default_port {
        if s.host.contains(':') {
            format!("[{}]", s.host)
        } else {
            s.host.clone()
        }
    } else if s.host.contains(':') {
        format!("[{}]:{}", s.host, s.port)
    } else {
        format!("{}:{}", s.host, s.port)
    };
    if s.query_string.is_empty() {
        format!("{}://{}{}", s.scheme, authority, s.path)
    } else {
        format!("{}://{}{}?{}", s.scheme, authority, s.path, s.query_string)
    }
}
