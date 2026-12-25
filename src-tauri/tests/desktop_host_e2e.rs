use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use simmock_desktop_lib::host_runtime::{
    DebugGraphQlRequest, DebugGrpcRequest, DebugHttpRequest, DebugSseRequest, DebugWsRequest,
    DesktopHostRuntime,
};
use simmock_desktop_lib::keyring::KeyringVault;
use simmock_desktop_lib::load_worker::{
    resolve_simmock_cli_binary, LoadStartRequest, LoadStreamEvent, LoadWorkerManager,
};
use simmock_desktop_lib::runtime_db::{
    RequestLogFilter, RuntimeDb, DEFAULT_MAX_EXAMPLE_VERSIONS,
};
use simmock_desktop_lib::tray::{format_tray_tooltip, TrayState};
use simmock_desktop_lib::HostShutdownGuard;
use simmock_matcher::{MatchMode, MatchOperator, MatchType, WsFrameMessage};
use simmock_protocol::{
    ApiSpec, AssertionSpec, AssetKind, AssetManifestEntry, BankOperationSpec, BankOperationType,
    CaptureRuleSpec, DataSourceSpec, DataSourceType, EnvVariableSpec, EnvironmentScope,
    EnvironmentSpec, ExampleStub, GrpcCallType, GrpcMethodSpec, LoadPlanSpec, LoadProfileMode,
    LoadProfileSpec, LoadReportEnvelope, LoadReportSource, ProtocolKind, ScenarioSpec,
    ScenarioStepKind, ScenarioStepSpec, SseEventSpec, UpstreamProxySpec, WsFrameSpec, WsFrameType,
    WsOnMessageRule, WsRulesSpec,
};
use sqlx::Row;
use tempfile::TempDir;
use tokio::sync::mpsc;

const GREETER_PROTO: &str = r#"
syntax = "proto3";
package demo;

message HelloRequest {
  string name = 1;
}

message HelloReply {
  string message = 1;
}

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
}
"#;

async fn setup_host_stack() -> (TempDir, DesktopHostRuntime, LoadWorkerManager) {
    let tmp = TempDir::new().expect("create tempdir");
    let db = RuntimeDb::open(&tmp.path().join("app-data/runtime.db"))
        .await
        .expect("open runtime db");
    let vault = KeyringVault::encrypted_only(tmp.path().join("app-data/vault"));
    let runtime =
        DesktopHostRuntime::with_watcher_debounce(db, vault, 80).expect("create host runtime");
    let load_worker = LoadWorkerManager::new(runtime.clone(), None);
    (tmp, runtime, load_worker)
}

fn make_stub(name: &str, status_code: u16, body: &str) -> ExampleStub {
    ExampleStub {
        name: name.to_string(),
        match_headers: BTreeMap::new(),
        match_query: BTreeMap::new(),
        match_body: BTreeMap::new(),
        match_mode: MatchMode::All,
        match_path_params: BTreeMap::new(),
        pre_steps: Vec::new(),
        status_code,
        response_headers: BTreeMap::from([(
            "content-type".to_string(),
            "application/json".to_string(),
        )]),
        response_body: body.to_string(),
        response_format: "json".to_string(),
        response_delay: 0,
        delay_strategy: "fixed".to_string(),
        delay_min: 0,
        delay_max: 0,
        asset_delivery: "inline".to_string(),
        is_recorded: false,
        sort_order: 0,
        is_default: true,
        sse_events: None,
        ws_rules: None,
    }
}

fn find_first_template_file(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_first_template_file(&path) {
                return Some(found);
            }
        } else if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            if name.contains(".template.") {
                return Some(path);
            }
        }
    }
    None
}

async fn poll_request_logs_until_non_empty(
    db: &RuntimeDb,
    workspace_id: &str,
    min_count: usize,
) -> Vec<simmock_desktop_lib::runtime_db::RequestLogRecord> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let logs = db
            .query_request_logs(workspace_id, &RequestLogFilter::default())
            .await
            .expect("query request logs");
        if logs.len() >= min_count || Instant::now() >= deadline {
            return logs;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

// =============================================================================
// 1. Plaintext Git-Friendly Workspace + Secret Hard Gate
// =============================================================================

#[tokio::test]
async fn e2e_workspace_creation_git_layout_and_secret_hard_gate() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("studio-workspace");

    let snap = runtime
        .create_workspace(&ws_dir, "e2e-studio", "E2E Studio", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();
    let data_dir = std::path::PathBuf::from(&snap.record.root_path);

    assert_eq!(
        data_dir,
        fs::canonicalize(ws_dir.join("E2E Studio")).expect("canonical named workspace dir")
    );
    assert!(!ws_dir.join("simmock.project.json").exists());
    assert!(!ws_dir.join(".gitignore").exists());
    assert!(!ws_dir.join("apis").exists());
    assert!(!ws_dir.join("environments").exists());
    assert!(data_dir.join("simmock.project.json").is_file());
    assert!(data_dir.join(".gitignore").is_file());
    let gitignore_text = fs::read_to_string(data_dir.join(".gitignore")).expect("read .gitignore");
    assert!(gitignore_text.contains(".simmock-cache"));

    // Reopening via parent dir or direct named dir must hit the exact same workspace.
    assert_eq!(
        runtime
            .open_workspace(&ws_dir)
            .await
            .expect("reopen via parent")
            .record
            .id,
        ws_id
    );
    assert_eq!(
        runtime
            .open_workspace(&data_dir)
            .await
            .expect("reopen via named folder")
            .record
            .id,
        ws_id
    );

    // Attempt to save a project with a plaintext secret inside an `is_secret: true` env variable.
    let mut forbidden_project = snap.project.clone();
    forbidden_project.environments[0].variables.push(EnvVariableSpec {
        key: "DB_PASSWORD".to_string(),
        default_value: Some("plaintext-forbidden-secret-999".to_string()),
        is_secret: true,
        description: "Must never be persisted in plaintext".to_string(),
    });

    let err = runtime
        .save_workspace_project(&ws_id, forbidden_project)
        .await
        .expect_err("plaintext secret must be rejected before disk write");
    assert_eq!(err.code, "protocol.secret_plaintext_forbidden");

    // Verify disk remains completely unpolluted by the rejected plaintext secret.
    let manifest_raw =
        fs::read_to_string(data_dir.join("simmock.project.json")).expect("read manifest");
    assert!(!manifest_raw.contains("plaintext-forbidden-secret-999"));
    let env_raw =
        fs::read_to_string(data_dir.join("environments/local-mock.env.json")).expect("read env file");
    assert!(!env_raw.contains("plaintext-forbidden-secret-999"));

    // Clean save with secret placeholder (`default_value: None`) succeeds and updates search index.
    let mut clean_project = snap.project;
    clean_project.environments[0].variables.push(EnvVariableSpec {
        key: "DB_PASSWORD".to_string(),
        default_value: None,
        is_secret: true,
        description: "Stored only in OS keyring / encrypted vault".to_string(),
    });
    clean_project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/catalog".to_string(),
        method: "GET".to_string(),
        path: "/api/catalog".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "List Catalog".to_string(),
        description: "Searchable catalog endpoint".to_string(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub("default", 200, r#"{"items":["book"]}"#)],
    });

    let saved = runtime
        .save_workspace_project(&ws_id, clean_project)
        .await
        .expect("clean save succeeds");
    assert_eq!(saved.project.apis.len(), 1);
    assert!(saved.parse_errors.is_empty());

    let hits = runtime
        .db()
        .search_entities(&ws_id, "catalog", Some("http"), 20)
        .await
        .expect("search entities");
    assert!(!hits.is_empty());
    assert!(hits.iter().any(|h| h.entity_kind == "api"));

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 2. External File Modification Triggers Hot Reload Without Restart
// =============================================================================

#[tokio::test]
async fn e2e_external_edit_triggers_hot_reload_without_restarting_port() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("hot-reload-ws");

    let snap = runtime
        .create_workspace(&ws_dir, "hot-reload", "Hot Reload Studio", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();
    let data_dir = std::path::PathBuf::from(&snap.record.root_path);

    let mut project = snap.project;
    project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/status".to_string(),
        method: "GET".to_string(),
        path: "/health".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Health Check".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub("ok", 200, r#"{"stage":"initial"}"#)],
    });
    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save initial project");

    let status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = status.port;

    let before = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/health"),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("initial http call");
    assert_eq!(before.status, 200);
    assert_eq!(before.body_json, Some(json!({ "stage": "initial" })));

    // Wait past self-write suppression window so external file edits are picked up by notify.
    tokio::time::sleep(Duration::from_millis(750)).await;
    let mut reload_rx = runtime.subscribe_workspace_reloads();

    let template_path =
        find_first_template_file(&data_dir.join("apis/status")).expect("template file exists");
    fs::write(&template_path, r#"{"stage":"hot-reloaded-on-disk"}"#)
        .expect("external template edit");

    let reload_notif = tokio::time::timeout(Duration::from_secs(5), reload_rx.recv())
        .await
        .expect("reload notification arrives in time")
        .expect("reload channel open");
    assert_eq!(reload_notif.workspace_id, ws_id);
    assert!(reload_notif.mock_reloaded);
    assert!(reload_notif.reload_error.is_none());

    // Hit the exact same bound port without restarting the mock listener.
    let after = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/health"),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("post-reload http call");
    assert_eq!(after.status, 200);
    assert_eq!(
        after.body_json,
        Some(json!({ "stage": "hot-reloaded-on-disk" }))
    );

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 3. Single-Port Five-Protocol Mock + DesktopLocalPolicy Self-Loop Guard
// =============================================================================

#[tokio::test]
async fn e2e_single_port_five_protocols_and_self_loop_guard() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("five-proto-e2e");

    let snap = runtime
        .create_workspace(&ws_dir, "five-proto", "Five Proto E2E", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();
    let data_dir = std::path::PathBuf::from(&snap.record.root_path);

    fs::create_dir_all(data_dir.join("protos")).expect("create protos dir");
    fs::write(data_dir.join("protos/greeter.proto"), GREETER_PROTO).expect("write greeter.proto");

    // Start mock first to allocate an ephemeral local port, then wire upstream_proxy to that port.
    let initial_status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = initial_status.port;

    let mut project = snap.project;
    project.directories = vec![
        "/http".to_string(),
        "/graphql".to_string(),
        "/sse".to_string(),
        "/ws".to_string(),
        "/grpc".to_string(),
    ];
    project.environments[0].variables.push(EnvVariableSpec {
        key: "ENV_TAG".to_string(),
        default_value: Some("desktop-e2e".to_string()),
        is_secret: false,
        description: "Tag rendered into mock response".to_string(),
    });
    project.environments.push(EnvironmentSpec {
        slug: "self-loop-upstream".to_string(),
        name: "Self Loop Upstream".to_string(),
        scope: EnvironmentScope::Local,
        is_default: false,
        variables: vec![EnvVariableSpec {
            key: "BASE_URL".to_string(),
            default_value: Some(format!("http://127.0.0.1:{port}")),
            is_secret: false,
            description: "Points intentionally back to own mock port".to_string(),
        }],
    });
    project.project.upstream_proxy = Some(UpstreamProxySpec {
        enabled: true,
        target_env_slug: "self-loop-upstream".to_string(),
        record_on_miss: false,
    });
    project.assets_manifest.push(AssetManifestEntry {
        asset_key: "proto-greeter".to_string(),
        kind: AssetKind::Proto,
        relative_path: "protos/greeter.proto".to_string(),
        mime_type: "text/plain".to_string(),
        sha256: "0".repeat(64),
        size_bytes: GREETER_PROTO.len() as u64,
    });

    let http_api = ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/http".to_string(),
        method: "GET".to_string(),
        path: "/api/orders".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Orders HTTP".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub(
            "orders-ok",
            200,
            r#"{"order_id":"ord-42","env":"${vars.ENV_TAG}"}"#,
        )],
    };

    let graphql_api = ApiSpec {
        protocol: ProtocolKind::Graphql,
        directory_path: "/graphql".to_string(),
        method: "POST".to_string(),
        path: "/graphql".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Users GraphQL".to_string(),
        description: String::new(),
        sort_order: 1,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub(
            "user-query",
            200,
            r#"{"data":{"user":{"id":"u-9","name":"Grace"}}}"#,
        )],
    };

    let mut sse_stub = make_stub("stream-ticks", 200, "");
    sse_stub.sse_events = Some(vec![
        SseEventSpec {
            event: "progress".to_string(),
            id: Some("1".to_string()),
            delay_ms: 0,
            data: r#"{"pct":50}"#.to_string(),
        },
        SseEventSpec {
            event: "complete".to_string(),
            id: Some("2".to_string()),
            delay_ms: 0,
            data: r#"{"pct":100}"#.to_string(),
        },
    ]);
    let sse_api = ApiSpec {
        protocol: ProtocolKind::Sse,
        directory_path: "/sse".to_string(),
        method: "GET".to_string(),
        path: "/events".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Progress SSE".to_string(),
        description: String::new(),
        sort_order: 2,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![sse_stub],
    };

    let mut ws_stub = make_stub("ws-chat", 101, "");
    ws_stub.ws_rules = Some(WsRulesSpec {
        on_connect: vec![WsFrameSpec {
            frame_type: WsFrameType::Text,
            payload: r#"{"event":"welcome"}"#.to_string(),
        }],
        on_message: vec![WsOnMessageRule {
            match_operator: MatchOperator::Contains,
            match_value: "ping".to_string(),
            reply_delay_ms: 0,
            replies: vec![WsFrameSpec {
                frame_type: WsFrameType::Text,
                payload: r#"{"event":"pong"}"#.to_string(),
            }],
        }],
        interval_push: None,
    });
    let ws_api = ApiSpec {
        protocol: ProtocolKind::Websocket,
        directory_path: "/ws".to_string(),
        method: "GET".to_string(),
        path: "/ws/chat".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Chat WS".to_string(),
        description: String::new(),
        sort_order: 3,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![ws_stub],
    };

    let grpc_api = ApiSpec {
        protocol: ProtocolKind::Grpc,
        directory_path: "/grpc".to_string(),
        method: "POST".to_string(),
        path: "/demo.Greeter/SayHello".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Greeter RPC".to_string(),
        description: String::new(),
        sort_order: 4,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: Some(GrpcMethodSpec {
            proto_asset_key: "proto-greeter".to_string(),
            service: "demo.Greeter".to_string(),
            method_name: "SayHello".to_string(),
            call_type: GrpcCallType::Unary,
            use_reflection: false,
        }),
        assertions: Vec::new(),
        examples: vec![make_stub(
            "hello",
            200,
            r#"{"message":"Hello, ${req.body.name}!"}"#,
        )],
    };

    project.apis = vec![http_api, graphql_api, sse_api, ws_api, grpc_api];
    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save five-protocol project");

    // Verify proto introspection works cleanly.
    let services = runtime
        .inspect_proto_services(&ws_id)
        .await
        .expect("inspect proto services");
    assert_eq!(services.len(), 1);
    assert_eq!(services[0].full_name, "demo.Greeter");
    assert_eq!(services[0].methods[0].name, "SayHello");

    // 1) HTTP
    let http_resp = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/api/orders"),
            assertions: vec![AssertionSpec {
                target: "status".to_string(),
                operator: MatchOperator::EqualTo,
                expected: Some(json!(200)),
            }],
            ..DebugHttpRequest::default()
        })
        .await
        .expect("execute HTTP");
    assert_eq!(http_resp.status, 200);
    assert!(http_resp.assertions_passed);
    assert_eq!(
        http_resp.body_json,
        Some(json!({ "order_id": "ord-42", "env": "desktop-e2e" }))
    );

    // 2) GraphQL
    let gql_resp = runtime
        .execute_graphql(DebugGraphQlRequest {
            workspace_id: Some(ws_id.clone()),
            url: format!("http://127.0.0.1:{port}/graphql"),
            query: "query GetUser { user { id name } }".to_string(),
            operation_name: Some("GetUser".to_string()),
            ..DebugGraphQlRequest::default()
        })
        .await
        .expect("execute GraphQL");
    assert_eq!(gql_resp.status, 200);
    assert_eq!(
        gql_resp.data,
        Some(json!({ "user": { "id": "u-9", "name": "Grace" } }))
    );

    // 3) SSE
    let mut streamed_sse = Vec::new();
    let sse_resp = runtime
        .execute_sse(
            DebugSseRequest {
                workspace_id: Some(ws_id.clone()),
                url: format!("http://127.0.0.1:{port}/events"),
                ..DebugSseRequest::default()
            },
            |ev| streamed_sse.push(ev),
        )
        .await
        .expect("execute SSE");
    assert_eq!(sse_resp.status, 200);
    assert_eq!(streamed_sse.len(), 2);
    assert_eq!(streamed_sse[0].event.as_deref(), Some("progress"));
    assert_eq!(streamed_sse[1].event.as_deref(), Some("complete"));

    // 4) WebSocket
    let mut streamed_ws = Vec::new();
    let ws_resp = runtime
        .execute_ws(
            DebugWsRequest {
                workspace_id: Some(ws_id.clone()),
                url: format!("ws://127.0.0.1:{port}/ws/chat"),
                outbound_frames: vec![WsFrameMessage {
                    frame_type: "text".to_string(),
                    payload: "ping-e2e".to_string(),
                }],
                expected_receive_count: Some(2),
                timeout_ms: Some(5_000),
                ..DebugWsRequest::default()
            },
            |frame| streamed_ws.push(frame),
        )
        .await
        .expect("execute WS");
    assert_eq!(ws_resp.received_frames.len(), 2);
    assert_eq!(streamed_ws.len(), 2);
    assert!(streamed_ws[0].payload.contains("welcome"));
    assert!(streamed_ws[1].payload.contains("pong"));

    // 5) gRPC
    let grpc_resp = runtime
        .execute_grpc(
            Some(&ws_id),
            DebugGrpcRequest {
                endpoint: format!("http://127.0.0.1:{port}"),
                service: "demo.Greeter".to_string(),
                method_name: "SayHello".to_string(),
                call_type: GrpcCallType::Unary,
                request_messages: vec![json!({ "name": "SimMock" })],
                timeout_ms: Some(5_000),
                ..DebugGrpcRequest::default()
            },
        )
        .await
        .expect("execute gRPC");
    assert_eq!(grpc_resp.grpc_status, 0);
    assert_eq!(
        grpc_resp.response_messages,
        vec![json!({ "message": "Hello, SimMock!" })]
    );

    // Verify DesktopLocalPolicy blocks Mock passthrough self-loop to its own listening port.
    let self_loop = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/unmatched-self-loop"),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("passthrough self-loop returns structured 502 response");
    assert_eq!(self_loop.status, 502);
    let self_loop_json = self_loop.body_json.as_ref().expect("502 error JSON");
    let self_loop_err = self_loop_json["error"].as_object().expect("error object");
    assert_eq!(self_loop_err.len(), 2, "unexpected keys in {self_loop_json}");
    assert_eq!(self_loop_err["code"], json!(502));
    assert!(self_loop_err["message"].as_str().is_some_and(|m| !m.trim().is_empty()));
    let self_loop_hdr = self_loop
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("x-simmock-error-code"))
        .map(|(_, v)| v.as_str());
    assert_eq!(
        self_loop_hdr,
        Some("outbound.self_loop"),
        "expected outbound.self_loop header, got: {:?}",
        self_loop.headers
    );

    // Verify TrayState syncs cleanly from live MockServerStatus entries.
    let tray = TrayState::new();
    tray.sync_from_mock_statuses(None, &runtime.list_mock_statuses());
    let tray_svcs = tray.services_snapshot();
    assert_eq!(tray_svcs.len(), 1);
    assert_eq!(tray_svcs[0].id, ws_id);
    assert_eq!(tray_svcs[0].port, port);
    assert_eq!(
        format_tray_tooltip(&tray_svcs),
        "SimMock — 1 mock service(s) running"
    );

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 4. SQLite WAL Traffic Scrubbing + 50-Snapshot Rolling Cap & Rollback
// =============================================================================

#[tokio::test]
async fn e2e_wal_traffic_scrubbing_and_example_snapshot_cap_and_rollback() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("wal-snapshot-ws");

    assert_eq!(
        runtime
            .db()
            .journal_mode()
            .await
            .expect("query journal mode")
            .to_ascii_lowercase(),
        "wal"
    );

    let snap = runtime
        .create_workspace(&ws_dir, "wal-snap", "WAL Snapshot Studio", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();
    let data_dir = std::path::PathBuf::from(&snap.record.root_path);

    let stable_stub = make_stub("primary", 200, r#"{"release":"stable"}"#);
    let mut project = snap.project;
    project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/items".to_string(),
        method: "GET".to_string(),
        path: "/api/release".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Release Info".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![stable_stub.clone()],
    });
    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save workspace");

    let status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = status.port;

    // Trigger traffic containing sensitive headers and verify scrubbed persistence in SQLite.
    let resp = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/api/release"),
            headers: BTreeMap::from([
                (
                    "Authorization".to_string(),
                    "Bearer super-secret-bearer-token-abc".to_string(),
                ),
                (
                    "X-Api-Key".to_string(),
                    "secret-api-key-xyz-999".to_string(),
                ),
            ]),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("send request with sensitive headers");
    assert_eq!(resp.status, 200);

    let logs = poll_request_logs_until_non_empty(runtime.db(), &ws_id, 1).await;
    assert!(!logs.is_empty(), "expected persisted request log");
    let latest = &logs[0];
    let serialized_headers =
        serde_json::to_string(&latest.request_headers).expect("serialize request headers");
    assert!(!serialized_headers.contains("super-secret-bearer-token-abc"));
    assert!(!serialized_headers.contains("secret-api-key-xyz-999"));
    assert_eq!(
        latest
            .request_headers
            .get("authorization")
            .map(String::as_str),
        Some("[REDACTED]")
    );
    assert_eq!(
        latest.request_headers.get("x-api-key").map(String::as_str),
        Some("[REDACTED]")
    );

    // Save 55 rolling snapshots for the same stub and verify automatic pruning to 50.
    let api_key = "GET:/api/release";
    for idx in 1..=55u32 {
        let s = make_stub("primary", 200, &format!(r#"{{"revision":{idx}}}"#));
        runtime
            .db()
            .save_example_version(
                &ws_id,
                api_key,
                "primary",
                &s,
                &format!("snapshot #{idx}"),
                DEFAULT_MAX_EXAMPLE_VERSIONS,
            )
            .await
            .expect("save rolling snapshot");
    }
    let versions = runtime
        .db()
        .list_example_versions(&ws_id, api_key, "primary")
        .await
        .expect("list snapshots");
    assert_eq!(versions.len(), DEFAULT_MAX_EXAMPLE_VERSIONS);
    assert_eq!(versions[0].note, "snapshot #55");
    assert_eq!(versions[49].note, "snapshot #6");

    // Save explicit rollback baseline, mutate stub to broken response, then roll back.
    let baseline = runtime
        .db()
        .save_example_version(
            &ws_id,
            api_key,
            "primary",
            &stable_stub,
            "stable baseline",
            DEFAULT_MAX_EXAMPLE_VERSIONS,
        )
        .await
        .expect("save stable snapshot");

    let mut mutated = runtime
        .get_workspace_snapshot(&ws_id)
        .await
        .expect("get snapshot")
        .project;
    mutated.apis[0].examples[0].response_body = r#"{"release":"broken"}"#.to_string();
    runtime
        .save_workspace_project(&ws_id, mutated)
        .await
        .expect("save broken stub");

    let broken_resp = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/api/release"),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("request broken stub");
    assert_eq!(broken_resp.body_json, Some(json!({ "release": "broken" })));

    let rolled_back = runtime
        .rollback_example_version(&ws_id, baseline.id)
        .await
        .expect("rollback example version");
    assert_eq!(
        rolled_back.project.apis[0].examples[0].response_body,
        r#"{"release":"stable"}"#
    );

    // Verify both on-disk template and live running Mock reverted immediately.
    let template_path =
        find_first_template_file(&data_dir.join("apis/items")).expect("template file exists");
    let disk_body = fs::read_to_string(&template_path).expect("read template on disk");
    assert!(disk_body.contains("stable"));

    let restored_resp = runtime
        .execute_http(DebugHttpRequest {
            workspace_id: Some(ws_id.clone()),
            method: "GET".to_string(),
            url: format!("http://127.0.0.1:{port}/api/release"),
            ..DebugHttpRequest::default()
        })
        .await
        .expect("request restored stub");
    assert_eq!(
        restored_resp.body_json,
        Some(json!({ "release": "stable" }))
    );

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 5. SQLite Data Bank + Three-Phase Scenario (setup / main / teardown)
// =============================================================================

#[tokio::test]
async fn e2e_sqlite_data_bank_and_three_phase_scenario() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("bank-scenario-e2e");

    let snap = runtime
        .create_workspace(&ws_dir, "bank-e2e", "Bank Scenario E2E", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();
    let data_dir = std::path::PathBuf::from(&snap.record.root_path);

    let sqlite_file = data_dir.join("datasets/bank_e2e.sqlite");
    fs::create_dir_all(sqlite_file.parent().expect("datasets parent")).expect("create datasets");
    {
        let opts = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&sqlite_file)
            .create_if_missing(true);
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .expect("create sqlite db");
        sqlx::query(
            "CREATE TABLE ledger (id INTEGER PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL)",
        )
        .execute(&pool)
        .await
        .expect("create ledger table");
        pool.close().await;
    }

    let status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = status.port;

    let mut project = snap.project;
    project.environments[0].variables[0].default_value = Some(format!("http://127.0.0.1:{port}"));
    project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/ledger".to_string(),
        method: "POST".to_string(),
        path: "/ledger/verify".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Verify Ledger".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub(
            "verified",
            200,
            r#"{"code":"${req.body.code}","amount":"${req.body.amount}","verified":true}"#,
        )],
    });
    project.bank.datasources.push(DataSourceSpec {
        key: "local-sqlite".to_string(),
        name: "Local SQLite".to_string(),
        scope: EnvironmentScope::Local,
        managed_by_server: false,
        db_type: DataSourceType::Sqlite,
        host: String::new(),
        port: None,
        database_name: "datasets/bank_e2e.sqlite".to_string(),
        username: String::new(),
        secret_ref: None,
        is_enabled: true,
    });
    project.bank.operations = vec![
        BankOperationSpec {
            key: "seed-ledger".to_string(),
            name: "Seed Ledger".to_string(),
            datasource_key: "local-sqlite".to_string(),
            op_type: BankOperationType::DbQuery,
            sql_text: Some(
                "INSERT INTO ledger (id, code, amount) VALUES (1, ${vars.order_code}, 250)"
                    .to_string(),
            ),
            redis_command: None,
            redis_args: None,
            is_write: true,
            timeout_ms: 3_000,
            max_rows: Some(100),
            capture_rules: Vec::new(),
        },
        BankOperationSpec {
            key: "query-ledger".to_string(),
            name: "Query Ledger".to_string(),
            datasource_key: "local-sqlite".to_string(),
            op_type: BankOperationType::DbQuery,
            sql_text: Some(
                "SELECT code, amount FROM ledger WHERE code = ${vars.order_code}".to_string(),
            ),
            redis_command: None,
            redis_args: None,
            is_write: false,
            timeout_ms: 3_000,
            max_rows: Some(100),
            capture_rules: vec![CaptureRuleSpec {
                var: "ledger_amount".to_string(),
                path: "$.rows[0].amount".to_string(),
            }],
        },
        BankOperationSpec {
            key: "cleanup-ledger".to_string(),
            name: "Cleanup Ledger".to_string(),
            datasource_key: "local-sqlite".to_string(),
            op_type: BankOperationType::DbQuery,
            sql_text: Some("DELETE FROM ledger WHERE code = ${vars.order_code}".to_string()),
            redis_command: None,
            redis_args: None,
            is_write: true,
            timeout_ms: 3_000,
            max_rows: Some(100),
            capture_rules: Vec::new(),
        },
    ];
    project.scenarios.push(ScenarioSpec {
        id: "scn-ledger-e2e".to_string(),
        name: "Ledger Three-Phase Scenario".to_string(),
        description: String::new(),
        variables: BTreeMap::from([(
            "order_code".to_string(),
            Value::String("ORD-DEFAULT".to_string()),
        )]),
        setup_steps: vec![ScenarioStepSpec {
            id: "setup-seed".to_string(),
            kind: ScenarioStepKind::BankOp,
            api_key: None,
            operation_key: Some("seed-ledger".to_string()),
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        }],
        main_steps: vec![
            ScenarioStepSpec {
                id: "main-query".to_string(),
                kind: ScenarioStepKind::BankOp,
                api_key: None,
                operation_key: Some("query-ledger".to_string()),
                override_body: None,
                var_name: None,
                value: None,
                delay_ms: None,
                extract: Vec::new(),
                assertions: Vec::new(),
            },
            ScenarioStepSpec {
                id: "main-verify-api".to_string(),
                kind: ScenarioStepKind::ApiCall,
                api_key: Some("POST:/ledger/verify".to_string()),
                operation_key: None,
                override_body: Some(
                    r#"{"code":"${vars.order_code}","amount":${vars.ledger_amount}}"#.to_string(),
                ),
                var_name: None,
                value: None,
                delay_ms: None,
                extract: Vec::new(),
                assertions: vec![
                    AssertionSpec {
                        target: "status".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(200)),
                    },
                    AssertionSpec {
                        target: "jsonpath:$.verified".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(true)),
                    },
                    AssertionSpec {
                        target: "jsonpath:$.amount".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(250)),
                    },
                ],
            },
        ],
        teardown_steps: vec![ScenarioStepSpec {
            id: "teardown-cleanup".to_string(),
            kind: ScenarioStepKind::BankOp,
            api_key: None,
            operation_key: Some("cleanup-ledger".to_string()),
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        }],
    });

    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save bank scenario project");

    // 1) Probe datasource health.
    let health = runtime
        .test_datasource(&ws_id, "local-sqlite")
        .await
        .expect("test sqlite datasource");
    assert!(health.ok);

    // 2) Execute a standalone Data Bank operation directly.
    let direct_op = runtime
        .execute_bank_operation(
            &ws_id,
            "query-ledger",
            BTreeMap::from([(
                "order_code".to_string(),
                Value::String("NON-EXISTENT".to_string()),
            )]),
        )
        .await
        .expect("execute direct bank op");
    assert_eq!(
        direct_op.sql.as_ref().expect("sql result").rows.len(),
        0
    );

    // 3) Run the three-phase Scenario with override variable and verify teardown cleaned up DB.
    let bundle = runtime
        .execute_scenario(
            &ws_id,
            "scn-ledger-e2e",
            None,
            BTreeMap::from([(
                "order_code".to_string(),
                Value::String("ORD-LIVE-77".to_string()),
            )]),
        )
        .await
        .expect("execute three-phase scenario");
    assert!(
        bundle.report.passed,
        "three-phase scenario failed: {:?}",
        bundle.report
    );
    assert_eq!(bundle.main_bank_op_warnings, vec!["query-ledger".to_string()]);
    assert_eq!(
        bundle.report.final_vars.get("ledger_amount"),
        Some(&json!(250))
    );

    // Confirm teardown deleted the seeded row from SQLite.
    let opts = sqlx::sqlite::SqliteConnectOptions::new().filename(&sqlite_file);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .expect("reopen sqlite db");
    let count_row = sqlx::query("SELECT COUNT(*) AS cnt FROM ledger")
        .fetch_one(&pool)
        .await
        .expect("count rows");
    let remaining: i64 = count_row.try_get("cnt").expect("cnt column");
    assert_eq!(remaining, 0, "teardown must clean up seeded row");
    pool.close().await;

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 6. Isolated `simmock-cli worker --stdio-ipc` Load Runs + Compare + Emergency Stop
// =============================================================================

async fn collect_until_completed(
    rx: &mut mpsc::Receiver<LoadStreamEvent>,
) -> (bool, usize, LoadReportEnvelope) {
    let mut saw_started = false;
    let mut tick_count = 0usize;
    let deadline = Instant::now() + Duration::from_secs(15);

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let event = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("load stream event arrives before timeout")
            .expect("load stream closed unexpectedly before Completed");

        match event {
            LoadStreamEvent::Started { .. } => saw_started = true,
            LoadStreamEvent::Tick { .. } => tick_count += 1,
            LoadStreamEvent::Completed { report, .. } => {
                return (saw_started, tick_count, report);
            }
            LoadStreamEvent::Failed { error, .. } => {
                panic!("load run failed unexpectedly: {error:?}");
            }
            LoadStreamEvent::Stopped { .. } => {
                panic!("load run stopped unexpectedly before Completed");
            }
        }
    }
}

#[tokio::test]
async fn e2e_isolated_load_worker_runs_compare_and_emergency_stop() {
    let cli_bin = resolve_simmock_cli_binary(None).expect("prebuilt simmock-cli binary resolves");
    assert!(cli_bin.is_file());

    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("load-worker-e2e");

    let snap = runtime
        .create_workspace(&ws_dir, "load-e2e", "Load E2E Studio", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();

    let status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = status.port;

    let mut project = snap.project;
    project.environments[0].variables[0].default_value = Some(format!("http://127.0.0.1:{port}"));
    project.environments.push(EnvironmentSpec {
        slug: "remote-prod".to_string(),
        name: "Remote Prod".to_string(),
        scope: EnvironmentScope::Server,
        is_default: false,
        variables: vec![EnvVariableSpec {
            key: "BASE_URL".to_string(),
            default_value: Some("https://api.example.com".to_string()),
            is_secret: false,
            description: "Non-loopback target".to_string(),
        }],
    });
    project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/load".to_string(),
        method: "GET".to_string(),
        path: "/ping".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Ping".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub("pong", 200, r#"{"pong":true}"#)],
    });
    project.scenarios.push(ScenarioSpec {
        id: "scn-ping".to_string(),
        name: "Ping Scenario".to_string(),
        description: String::new(),
        variables: BTreeMap::new(),
        setup_steps: Vec::new(),
        main_steps: vec![ScenarioStepSpec {
            id: "step-ping".to_string(),
            kind: ScenarioStepKind::ApiCall,
            api_key: Some("GET:/ping".to_string()),
            operation_key: None,
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: vec![AssertionSpec {
                target: "status".to_string(),
                operator: MatchOperator::EqualTo,
                expected: Some(json!(200)),
            }],
        }],
        teardown_steps: Vec::new(),
    });
    project.load_plans = vec![
        LoadPlanSpec {
            id: "plan-remote-high".to_string(),
            name: "Remote High Load".to_string(),
            scenario_id: "scn-ping".to_string(),
            target_env_slug: "remote-prod".to_string(),
            profile: LoadProfileSpec {
                mode: LoadProfileMode::ConstantRps,
                max_vus: 30,
                target_rps: Some(2_000),
                duration_sec: Some(5),
                stages: Vec::new(),
            },
            datasets: Vec::new(),
            sla_rules: Vec::new(),
            push_report_to_server: false,
        },
        LoadPlanSpec {
            id: "plan-short-baseline".to_string(),
            name: "Short Loopback Baseline".to_string(),
            scenario_id: "scn-ping".to_string(),
            target_env_slug: "local-mock".to_string(),
            profile: LoadProfileSpec {
                mode: LoadProfileMode::FixedVu,
                max_vus: 2,
                target_rps: None,
                duration_sec: Some(2),
                stages: Vec::new(),
            },
            datasets: Vec::new(),
            sla_rules: Vec::new(),
            push_report_to_server: false,
        },
        LoadPlanSpec {
            id: "plan-short-candidate".to_string(),
            name: "Short Loopback Candidate".to_string(),
            scenario_id: "scn-ping".to_string(),
            target_env_slug: "local-mock".to_string(),
            profile: LoadProfileSpec {
                mode: LoadProfileMode::FixedVu,
                max_vus: 3,
                target_rps: None,
                duration_sec: Some(2),
                stages: Vec::new(),
            },
            datasets: Vec::new(),
            sla_rules: Vec::new(),
            push_report_to_server: false,
        },
        LoadPlanSpec {
            id: "plan-long-cancel".to_string(),
            name: "Long Cancelable Plan".to_string(),
            scenario_id: "scn-ping".to_string(),
            target_env_slug: "local-mock".to_string(),
            profile: LoadProfileSpec {
                mode: LoadProfileMode::FixedVu,
                max_vus: 2,
                target_rps: None,
                duration_sec: Some(30),
                stages: Vec::new(),
            },
            datasets: Vec::new(),
            sla_rules: Vec::new(),
            push_report_to_server: false,
        },
    ];

    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save load plans project");

    // 1) Non-loopback high-load gate blocks unconfirmed remote target.
    let (gate_tx, _gate_rx) = mpsc::channel(16);
    let gate_err = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id.clone(),
                plan_id: "plan-remote-high".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            gate_tx,
        )
        .await
        .expect_err("unconfirmed non-loopback high load must be blocked");
    assert_eq!(gate_err.code, "desktop.load_confirm_required");

    // 2) Run two short isolated loopback load tests and compare persisted Desktop reports.
    let (tx_a, mut rx_a) = mpsc::channel(128);
    let _receipt_a = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id.clone(),
                plan_id: "plan-short-baseline".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            tx_a,
        )
        .await
        .expect("start baseline load run");
    let (started_a, ticks_a, report_a) = collect_until_completed(&mut rx_a).await;
    assert!(started_a);
    assert!(ticks_a >= 1, "expected at least one MetricsTick in run A");
    assert_eq!(report_a.source, LoadReportSource::Desktop);
    assert!(report_a.summary.total_requests > 0);

    let (tx_b, mut rx_b) = mpsc::channel(128);
    let _receipt_b = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id.clone(),
                plan_id: "plan-short-candidate".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            tx_b,
        )
        .await
        .expect("start candidate load run");
    let (started_b, ticks_b, report_b) = collect_until_completed(&mut rx_b).await;
    assert!(started_b);
    assert!(ticks_b >= 1, "expected at least one MetricsTick in run B");
    assert_eq!(report_b.source, LoadReportSource::Desktop);
    assert!(report_b.summary.total_requests > 0);

    let listed_reports = runtime
        .db()
        .list_load_reports(&ws_id, None, 20)
        .await
        .expect("list persisted reports");
    assert_eq!(listed_reports.len(), 2);

    let comparison = runtime
        .db()
        .compare_load_reports(&ws_id, &report_a.report_id, &report_b.report_id)
        .await
        .expect("compare persisted desktop load reports");
    assert_eq!(comparison.baseline_report_id, report_a.report_id);
    assert_eq!(comparison.candidate_report_id, report_b.report_id);
    assert!(comparison.avg_rps.baseline > 0.0);
    assert!(comparison.avg_rps.candidate > 0.0);

    // 3) Start a 30s load run and emergency-stop mid-flight (<= 2s, zero orphan process).
    let (tx_long, mut rx_long) = mpsc::channel(128);
    let long_receipt = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id.clone(),
                plan_id: "plan-long-cancel".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            tx_long,
        )
        .await
        .expect("start long cancelable load run");

    let first_ev = tokio::time::timeout(Duration::from_secs(5), rx_long.recv())
        .await
        .expect("long run emits Started")
        .expect("long run channel open");
    assert!(matches!(first_ev, LoadStreamEvent::Started { .. }));
    assert!(load_worker
        .list_active_runs()
        .iter()
        .any(|r| r.run_id == long_receipt.run_id));

    let stop_started = Instant::now();
    let stopped = load_worker
        .stop_run(&long_receipt.run_id)
        .await
        .expect("stop long load run");
    let stop_elapsed = stop_started.elapsed();
    assert!(stopped);
    assert!(
        stop_elapsed <= Duration::from_secs(2),
        "emergency stop must finish within 2s, took {stop_elapsed:?}"
    );
    assert!(load_worker.list_active_runs().is_empty());

    // Drain stream until Stopped arrives (allowing brief post-reap report assembly).
    let mut saw_stopped = false;
    let drain_deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < drain_deadline {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, rx_long.recv()).await {
            Ok(Some(LoadStreamEvent::Stopped { run_id, .. })) => {
                assert_eq!(run_id, long_receipt.run_id);
                saw_stopped = true;
                break;
            }
            Ok(Some(_)) => continue,
            Ok(None) | Err(_) => break,
        }
    }
    assert!(saw_stopped, "expected LoadStreamEvent::Stopped after stop_run");

    load_worker.shutdown_all().await;
    runtime.shutdown_all().await;
}

// =============================================================================
// 7. Full Host Shutdown Resource Reclamation & Post-Shutdown Rejection
// =============================================================================

#[tokio::test]
async fn e2e_full_shutdown_reclaims_all_resources_and_rejects_new_work() {
    let (tmp, runtime, load_worker) = setup_host_stack().await;
    let ws_dir = tmp.path().join("shutdown-e2e");

    let snap = runtime
        .create_workspace(&ws_dir, "shutdown-e2e", "Shutdown E2E Studio", 0)
        .await
        .expect("create workspace");
    let ws_id = snap.record.id.clone();

    let status = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect("start mock server");
    let port = status.port;

    let mut project = snap.project;
    project.environments[0].variables[0].default_value = Some(format!("http://127.0.0.1:{port}"));
    project.apis.push(ApiSpec {
        protocol: ProtocolKind::Http,
        directory_path: "/ping".to_string(),
        method: "GET".to_string(),
        path: "/ping".to_string(),
        match_type: MatchType::Exact,
        priority: 0,
        name: "Ping".to_string(),
        description: String::new(),
        sort_order: 0,
        pre_steps: Vec::new(),
        post_steps: Vec::new(),
        grpc: None,
        assertions: Vec::new(),
        examples: vec![make_stub("ok", 200, r#"{"ok":true}"#)],
    });
    project.scenarios.push(ScenarioSpec {
        id: "scn-shutdown".to_string(),
        name: "Shutdown Scenario".to_string(),
        description: String::new(),
        variables: BTreeMap::new(),
        setup_steps: Vec::new(),
        main_steps: vec![ScenarioStepSpec {
            id: "step-ping".to_string(),
            kind: ScenarioStepKind::ApiCall,
            api_key: Some("GET:/ping".to_string()),
            operation_key: None,
            override_body: None,
            var_name: None,
            value: None,
            delay_ms: None,
            extract: Vec::new(),
            assertions: Vec::new(),
        }],
        teardown_steps: Vec::new(),
    });
    project.load_plans.push(LoadPlanSpec {
        id: "plan-shutdown".to_string(),
        name: "Long Shutdown Plan".to_string(),
        scenario_id: "scn-shutdown".to_string(),
        target_env_slug: "local-mock".to_string(),
        profile: LoadProfileSpec {
            mode: LoadProfileMode::FixedVu,
            max_vus: 2,
            target_rps: None,
            duration_sec: Some(30),
            stages: Vec::new(),
        },
        datasets: Vec::new(),
        sla_rules: Vec::new(),
        push_report_to_server: false,
    });
    runtime
        .save_workspace_project(&ws_id, project)
        .await
        .expect("save shutdown project");

    let tray = TrayState::new();
    tray.sync_from_mock_statuses(None, &runtime.list_mock_statuses());
    assert_eq!(tray.services_snapshot().len(), 1);

    let (tx, mut rx) = mpsc::channel(64);
    let _receipt = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id.clone(),
                plan_id: "plan-shutdown".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            tx,
        )
        .await
        .expect("start active load run prior to shutdown");
    let _ = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("wait for Started");
    assert_eq!(load_worker.list_active_runs().len(), 1);

    // Coordinate full shutdown through HostShutdownGuard (same order as lib.rs).
    let shutdown_guard = HostShutdownGuard::new();
    let forwarder_stopped = Arc::new(AtomicBool::new(false));
    let flag_clone = Arc::clone(&forwarder_stopped);
    let mut events_rx = shutdown_guard.subscribe_events_shutdown();
    shutdown_guard.register_forwarder_task(tokio::spawn(async move {
        let _ = events_rx.changed().await;
        flag_clone.store(true, Ordering::SeqCst);
    }));

    let lw_clone = load_worker.clone();
    let rt_clone = runtime.clone();
    let tray_clone = tray.clone();
    shutdown_guard
        .run_once(|| async move {
            lw_clone.shutdown_all().await;
            rt_clone.shutdown_all().await;
            tray_clone.sync_from_mock_statuses(None, &[]);
        })
        .await;

    assert!(shutdown_guard.is_shutdown_completed());
    assert!(forwarder_stopped.load(Ordering::SeqCst));
    assert!(load_worker.list_active_runs().is_empty());
    assert!(runtime.list_mock_statuses().is_empty());
    assert!(tray.services_snapshot().is_empty());

    // Subsequent mock starts and load runs must cleanly fail with `desktop.runtime_shutdown`.
    let mock_err = runtime
        .start_mock_server(&ws_id, Some(0))
        .await
        .expect_err("mock start after shutdown must fail");
    assert_eq!(mock_err.code, "desktop.runtime_shutdown");

    let (post_tx, _post_rx) = mpsc::channel(8);
    let load_err = load_worker
        .start_load_run(
            LoadStartRequest {
                workspace_id: ws_id,
                plan_id: "plan-shutdown".to_string(),
                env_slug: None,
                confirm_non_loopback: false,
                request_timeout_ms: Some(3_000),
                extra_vars: BTreeMap::new(),
            },
            post_tx,
        )
        .await
        .expect_err("load start after shutdown must fail");
    assert_eq!(load_err.code, "desktop.runtime_shutdown");
}
