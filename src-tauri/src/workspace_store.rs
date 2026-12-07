//! Plaintext Git-friendly workspace persistence, secret hard-gating, and fault-isolated loading.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read as _, Write as _};
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use simmock_matcher::MatchType;
use simmock_protocol::{
    validate_project_json_secrets, validate_project_secrets, ApiSpec, AssertionSpec, AssetKind,
    AssetManifestEntry, BankOperationSpec, BankSpec, BankVariableSpec, DataSourceSpec,
    EnvVariableSpec, EnvironmentScope, EnvironmentSpec, ExampleStub, GrpcMethodSpec, LoadPlanSpec,
    ProjectMeta, ProtocolKind, ScenarioSpec, ScenarioStepSpec, SimMockProjectEnvelope,
    PROJECT_FORMAT,
};
use simmock_runner::DEFAULT_MAX_RESPONSE_BYTES;

use crate::error::DesktopHostError;
use crate::watcher::SelfWriteTracker;

const REQUIRED_GITIGNORE_RULES: [&str; 3] = ["*.local.json", ".simmock-cache/", "*.secret"];
const MAX_SLUG_LEN: usize = 80;

/// Storage layout detected when loading a workspace directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceLayoutKind {
    /// Standard Git-friendly multi-file workspace layout.
    SplitDirectory,
    /// Single-file monolithic `simmock.project.json` compatibility layout.
    MonolithicFile,
}

/// Fault-isolated diagnostic emitted when an individual workspace file cannot be parsed or validated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceParseError {
    /// Workspace-relative path (forward-slash separated) of the faulty file.
    pub relative_path: String,
    /// Structured bilingual diagnostic describing the parse or validation failure.
    pub error: DesktopHostError,
}

/// Result of loading a workspace directory, including healthy assets, `.proto` sources,
/// and any isolated single-file parse errors.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkspaceLoadResult {
    /// Loaded project envelope containing all valid entities.
    pub project: SimMockProjectEnvelope,
    /// Non-fatal single-file parse or secret-hygiene diagnostics.
    pub parse_errors: Vec<WorkspaceParseError>,
    /// Loaded `.proto` text sources keyed by manifest `relative_path`.
    pub proto_sources: BTreeMap<String, String>,
    /// Detected layout kind for this workspace.
    pub layout: WorkspaceLayoutKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProjectManifestFile {
    format: String,
    exported_at: String,
    project: ProjectMeta,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    directories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ApiFileSpec {
    protocol: ProtocolKind,
    #[serde(default)]
    directory_path: String,
    method: String,
    path: String,
    match_type: MatchType,
    #[serde(default)]
    priority: i32,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    sort_order: i32,
    #[serde(default)]
    pre_steps: Vec<ScenarioStepSpec>,
    #[serde(default)]
    post_steps: Vec<ScenarioStepSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grpc: Option<GrpcMethodSpec>,
    #[serde(default)]
    assertions: Vec<AssertionSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    examples: Vec<ExampleStub>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StubMetaFile {
    #[serde(flatten)]
    stub: ExampleStub,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    template_file: Option<String>,
}

/// Validates that `rel` is a safe workspace-relative path without traversal, backslashes,
/// NUL bytes, Windows drive prefixes, or absolute roots.
pub fn validate_relative_path(rel: &str) -> Result<PathBuf, DesktopHostError> {
    let trimmed = rel.trim();
    if trimmed.is_empty()
        || trimmed != rel
        || rel.contains('\0')
        || rel.contains('\\')
        || rel.starts_with('/')
    {
        return Err(invalid_workspace_path_error(
            format!("非法的相对路径 `{rel}`：禁止空路径、首尾空白、反斜杠、NUL 或绝对路径"),
            format!(
                "Invalid relative workspace path `{rel}`: empty, whitespace-padded, backslash, NUL, or absolute paths are forbidden"
            ),
        ));
    }

    let mut clean = PathBuf::new();
    let mut is_first = true;
    for component in Path::new(rel).components() {
        match component {
            Component::Normal(seg) => {
                let seg_str = seg.to_string_lossy();
                if is_first && has_drive_prefix(&seg_str) {
                    return Err(invalid_workspace_path_error(
                        format!("非法的工作区路径 `{rel}`：禁止盘符前缀"),
                        format!("Invalid workspace path `{rel}`: drive prefixes are forbidden"),
                    ));
                }
                is_first = false;
                clean.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(invalid_workspace_path_error(
                    format!("检测到工作区路径越界穿越 `{rel}`，已拒绝访问"),
                    format!("Workspace path traversal rejected for `{rel}`"),
                ));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(invalid_workspace_path_error(
            format!("非法的工作区相对路径 `{rel}`"),
            format!("Invalid relative workspace path `{rel}`"),
        ));
    }

    Ok(clean)
}

/// Resolves `rel` safely inside `root`, rejecting path traversal and any existing or
/// broken symlink that escapes `canonicalize(root)`.
pub fn resolve_safe_workspace_path(root: &Path, rel: &str) -> Result<PathBuf, DesktopHostError> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let clean_rel = validate_relative_path(rel)?;
    resolve_clean_relative_under_canonical_root(&canonical_root, &clean_rel, rel)
}

/// Idempotently ensures required secret/cache ignore rules exist in `<root>/.gitignore`
/// without clobbering existing user entries.
pub fn ensure_workspace_gitignore(
    root: &Path,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    let target = resolve_safe_workspace_path(root, ".gitignore")?;
    let existing = match fs::symlink_metadata(&target) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => {
            return Err(DesktopHostError::io(
                "无法读取工作区 .gitignore 元数据",
                "Failed to inspect workspace .gitignore metadata",
                err,
            ));
        }
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                ensure_symlink_contained(&canonicalize_workspace_root(root)?, &target, ".gitignore")?;
            }
            if !target.is_file() {
                return Err(invalid_workspace_path_error(
                    "工作区 `.gitignore` 不是普通文件",
                    "Workspace `.gitignore` is not a regular file",
                ));
            }
            fs::read_to_string(&target).map_err(|err| {
                DesktopHostError::io(
                    "无法读取工作区 .gitignore",
                    "Failed to read workspace .gitignore",
                    err,
                )
            })?
        }
    };

    let present: HashSet<&str> = existing.lines().map(str::trim).collect();
    let missing: Vec<&str> = REQUIRED_GITIGNORE_RULES
        .iter()
        .copied()
        .filter(|rule| !present.contains(*rule))
        .collect();

    if missing.is_empty() {
        return Ok(());
    }

    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    for rule in missing {
        updated.push_str(rule);
        updated.push('\n');
    }

    atomic_write_bytes(&target, updated.as_bytes(), tracker)
}

/// Constructs a clean, secret-free default [`SimMockProjectEnvelope`] for initializing a new workspace.
#[must_use]
pub fn create_default_project(code: &str, name: &str, default_port: u16) -> SimMockProjectEnvelope {
    let trimmed_code = code.trim();
    let effective_code = if trimmed_code.is_empty() {
        "simmock-project".to_string()
    } else {
        slugify_filename(trimmed_code, "simmock-project")
    };
    let trimmed_name = name.trim();
    let effective_name = if trimmed_name.is_empty() {
        effective_code.clone()
    } else {
        trimmed_name.to_string()
    };

    SimMockProjectEnvelope {
        format: PROJECT_FORMAT.to_string(),
        exported_at: Utc::now().to_rfc3339(),
        project: ProjectMeta {
            code: effective_code,
            name: effective_name,
            description: String::new(),
            faker_locale: "zh_CN".to_string(),
            base_path: String::new(),
            default_port,
            global_headers: BTreeMap::new(),
            upstream_proxy: None,
        },
        directories: Vec::new(),
        environments: vec![EnvironmentSpec {
            slug: "local-mock".to_string(),
            name: "Local Mock".to_string(),
            scope: EnvironmentScope::Local,
            is_default: true,
            variables: vec![EnvVariableSpec {
                key: "BASE_URL".to_string(),
                default_value: Some(format!("http://127.0.0.1:{default_port}")),
                is_secret: false,
                description: "Local mock server base URL".to_string(),
            }],
        }],
        apis: Vec::new(),
        bank: BankSpec::default(),
        scenarios: Vec::new(),
        load_plans: Vec::new(),
        assets_manifest: Vec::new(),
    }
}

/// Validates secret hygiene & path safety first, then atomically writes a project into the
/// Git-friendly split workspace layout while recording all writes in `tracker`.
pub fn save_workspace(
    root: &Path,
    project: &SimMockProjectEnvelope,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    // Hard secret gate BEFORE touching disk.
    validate_project_secrets(project).map_err(DesktopHostError::from)?;
    let raw_value = serde_json::to_value(project).map_err(|err| {
        DesktopHostError::internal(
            format!("序列化项目契约用于安全校验失败：{err}"),
            format!("Failed to serialize project contract for secret validation: {err}"),
        )
    })?;
    validate_project_json_secrets(&raw_value).map_err(DesktopHostError::from)?;
    validate_no_smp_tokens_in_json(&raw_value, "simmock.project.json")?;

    // Validate logical paths and manifest relative paths BEFORE touching disk.
    let mut planned_api_dirs = Vec::with_capacity(project.apis.len());
    for dir in &project.directories {
        let _ = sanitize_logical_directory_segments(dir)?;
    }
    for api in &project.apis {
        planned_api_dirs.push(sanitize_logical_directory_segments(&api.directory_path)?);
    }
    for asset in &project.assets_manifest {
        let _ = validate_relative_path(&asset.relative_path)?;
    }

    // Reject if `root` exists and is not a directory.
    if let Ok(meta) = fs::symlink_metadata(root) {
        if !meta.is_dir() && !meta.file_type().is_symlink() {
            return Err(invalid_workspace_path_error(
                format!("工作区路径 `{}` 不是目录", root.display()),
                format!("Workspace path `{}` is not a directory", root.display()),
            ));
        }
    }

    // Ensure root exists (only after every validation passed!).
    ensure_dir_all_tracked(root, tracker)?;
    let canonical_root = canonicalize_workspace_root(root)?;

    // Pre-validate all top-level managed paths against pre-existing escaping symlinks.
    for managed_rel in [
        "simmock.project.json",
        ".gitignore",
        "environments",
        "bank",
        "bank/datasources.json",
        "bank/variables.json",
        "bank/operations.json",
        "apis",
        "scenarios",
        "load_plans",
        "protos",
        "datasets",
        "assets",
        "assets/assets.json",
    ] {
        let _ = resolve_safe_workspace_path(&canonical_root, managed_rel)?;
    }

    // 1. Ensure `.gitignore` rules are present.
    ensure_workspace_gitignore(&canonical_root, tracker)?;

    // 2. Write `simmock.project.json` manifest.
    let manifest = ProjectManifestFile {
        format: project.format.clone(),
        exported_at: project.exported_at.clone(),
        project: project.project.clone(),
        directories: project.directories.clone(),
    };
    let manifest_path = resolve_safe_workspace_path(&canonical_root, "simmock.project.json")?;
    let manifest_json = to_pretty_json_deterministic(&manifest)?;
    atomic_write_bytes(&manifest_path, manifest_json.as_bytes(), tracker)?;

    // 3. Write `environments/<slug>.env.json`.
    let env_dir = resolve_safe_workspace_path(&canonical_root, "environments")?;
    ensure_dir_all_tracked(&env_dir, tracker)?;
    let mut written_env_files = HashSet::new();
    let mut used_env_slugs: HashSet<String> = HashSet::new();
    for env in &project.environments {
        let base_slug = slugify_filename(&env.slug, "env");
        let unique_slug = disambiguate_slug(&mut used_env_slugs, &base_slug);
        let rel = format!("environments/{unique_slug}.env.json");
        let path = resolve_safe_workspace_path(&canonical_root, &rel)?;
        let json = to_pretty_json_deterministic(env)?;
        atomic_write_bytes(&path, json.as_bytes(), tracker)?;
        written_env_files.insert(path);
    }
    cleanup_stale_files_in_flat_dir(&env_dir, ".env.json", &written_env_files, tracker)?;

    // 4. Write `bank/{datasources,variables,operations}.json`.
    let bank_dir = resolve_safe_workspace_path(&canonical_root, "bank")?;
    ensure_dir_all_tracked(&bank_dir, tracker)?;
    let ds_path = resolve_safe_workspace_path(&canonical_root, "bank/datasources.json")?;
    atomic_write_bytes(
        &ds_path,
        to_pretty_json_deterministic(&project.bank.datasources)?.as_bytes(),
        tracker,
    )?;
    let vars_path = resolve_safe_workspace_path(&canonical_root, "bank/variables.json")?;
    atomic_write_bytes(
        &vars_path,
        to_pretty_json_deterministic(&project.bank.variables)?.as_bytes(),
        tracker,
    )?;
    let ops_path = resolve_safe_workspace_path(&canonical_root, "bank/operations.json")?;
    atomic_write_bytes(
        &ops_path,
        to_pretty_json_deterministic(&project.bank.operations)?.as_bytes(),
        tracker,
    )?;

    // 5. Write `apis/<sanitized_dir>/<slug>.api.json` + `<slug>.stubs/<idx>-<stub>.meta.json` + `.template.<ext>`.
    let apis_dir = resolve_safe_workspace_path(&canonical_root, "apis")?;
    ensure_dir_all_tracked(&apis_dir, tracker)?;
    let mut written_api_files = HashSet::new();
    let mut used_api_slugs: HashMap<PathBuf, HashSet<String>> = HashMap::new();

    for (api, dir_segments) in project.apis.iter().zip(planned_api_dirs.iter()) {
        let mut rel_dir = PathBuf::from("apis");
        for seg in dir_segments {
            rel_dir.push(seg);
        }
        let rel_dir_str = path_to_slash_string(&rel_dir);
        let abs_dir = resolve_safe_workspace_path(&canonical_root, &rel_dir_str)?;
        ensure_dir_all_tracked(&abs_dir, tracker)?;

        let dir_used = used_api_slugs.entry(rel_dir.clone()).or_default();
        let raw_slug = build_api_slug(api);
        let unique_slug = disambiguate_slug(dir_used, &raw_slug);

        let api_rel = format!("{rel_dir_str}/{unique_slug}.api.json");
        let api_path = resolve_safe_workspace_path(&canonical_root, &api_rel)?;
        let api_file = ApiFileSpec {
            protocol: api.protocol,
            directory_path: api.directory_path.clone(),
            method: api.method.clone(),
            path: api.path.clone(),
            match_type: api.match_type,
            priority: api.priority,
            name: api.name.clone(),
            description: api.description.clone(),
            sort_order: api.sort_order,
            pre_steps: api.pre_steps.clone(),
            post_steps: api.post_steps.clone(),
            grpc: api.grpc.clone(),
            assertions: api.assertions.clone(),
            examples: Vec::new(),
        };
        atomic_write_bytes(
            &api_path,
            to_pretty_json_deterministic(&api_file)?.as_bytes(),
            tracker,
        )?;
        written_api_files.insert(api_path);

        if !api.examples.is_empty() {
            let stubs_rel_dir = format!("{rel_dir_str}/{unique_slug}.stubs");
            let stubs_abs_dir = resolve_safe_workspace_path(&canonical_root, &stubs_rel_dir)?;
            ensure_dir_all_tracked(&stubs_abs_dir, tracker)?;

            let width = api
                .examples
                .len()
                .saturating_sub(1)
                .to_string()
                .len()
                .max(2);

            for (idx, stub) in api.examples.iter().enumerate() {
                let stub_slug = slugify_filename(&stub.name, "stub");
                let base_name = format!("{idx:0width$}-{stub_slug}");
                let ext = template_extension_for_stub(stub);
                let template_filename = format!("{base_name}.template.{ext}");
                let meta_filename = format!("{base_name}.meta.json");

                let template_rel = format!("{stubs_rel_dir}/{template_filename}");
                let template_path = resolve_safe_workspace_path(&canonical_root, &template_rel)?;
                atomic_write_bytes(&template_path, stub.response_body.as_bytes(), tracker)?;
                written_api_files.insert(template_path);

                let mut meta_stub = stub.clone();
                meta_stub.response_body.clear();
                let meta_file = StubMetaFile {
                    stub: meta_stub,
                    template_file: Some(template_filename),
                };
                let meta_rel = format!("{stubs_rel_dir}/{meta_filename}");
                let meta_path = resolve_safe_workspace_path(&canonical_root, &meta_rel)?;
                atomic_write_bytes(
                    &meta_path,
                    to_pretty_json_deterministic(&meta_file)?.as_bytes(),
                    tracker,
                )?;
                written_api_files.insert(meta_path);
            }
        }
    }
    cleanup_stale_api_tree(&apis_dir, &written_api_files, tracker)?;

    // 6. Write `scenarios/<slug>.scenario.json`.
    let scenarios_dir = resolve_safe_workspace_path(&canonical_root, "scenarios")?;
    ensure_dir_all_tracked(&scenarios_dir, tracker)?;
    let mut written_scenario_files = HashSet::new();
    let mut used_scenario_slugs: HashSet<String> = HashSet::new();
    for scenario in &project.scenarios {
        let base_slug = slugify_filename(&scenario.id, "scenario");
        let unique_slug = disambiguate_slug(&mut used_scenario_slugs, &base_slug);
        let rel = format!("scenarios/{unique_slug}.scenario.json");
        let path = resolve_safe_workspace_path(&canonical_root, &rel)?;
        atomic_write_bytes(
            &path,
            to_pretty_json_deterministic(scenario)?.as_bytes(),
            tracker,
        )?;
        written_scenario_files.insert(path);
    }
    cleanup_stale_files_in_flat_dir(
        &scenarios_dir,
        ".scenario.json",
        &written_scenario_files,
        tracker,
    )?;

    // 7. Write `load_plans/<slug>.load.json`.
    let load_plans_dir = resolve_safe_workspace_path(&canonical_root, "load_plans")?;
    ensure_dir_all_tracked(&load_plans_dir, tracker)?;
    let mut written_load_plan_files = HashSet::new();
    let mut used_load_slugs: HashSet<String> = HashSet::new();
    for plan in &project.load_plans {
        let base_slug = slugify_filename(&plan.id, "load-plan");
        let unique_slug = disambiguate_slug(&mut used_load_slugs, &base_slug);
        let rel = format!("load_plans/{unique_slug}.load.json");
        let path = resolve_safe_workspace_path(&canonical_root, &rel)?;
        atomic_write_bytes(
            &path,
            to_pretty_json_deterministic(plan)?.as_bytes(),
            tracker,
        )?;
        written_load_plan_files.insert(path);
    }
    cleanup_stale_files_in_flat_dir(
        &load_plans_dir,
        ".load.json",
        &written_load_plan_files,
        tracker,
    )?;

    // 8. Ensure asset directories exist & write `assets/assets.json` without touching user files.
    for dir_rel in ["protos", "datasets", "assets"] {
        let dir_path = resolve_safe_workspace_path(&canonical_root, dir_rel)?;
        ensure_dir_all_tracked(&dir_path, tracker)?;
    }
    let assets_manifest_path = resolve_safe_workspace_path(&canonical_root, "assets/assets.json")?;
    atomic_write_bytes(
        &assets_manifest_path,
        to_pretty_json_deterministic(&project.assets_manifest)?.as_bytes(),
        tracker,
    )?;

    Ok(())
}

/// Loads a workspace directory (either split directory layout or single-file monolithic
/// `simmock.project.json`), enforcing path/symlink safety, secret hygiene, and single-file fault isolation.
pub fn load_workspace(root: &Path) -> Result<WorkspaceLoadResult, DesktopHostError> {
    if !root.exists() {
        return Err(DesktopHostError::not_found(
            format!("工作区目录 `{}`", root.display()),
            format!("Workspace directory `{}`", root.display()),
        ));
    }
    let canonical_root = canonicalize_workspace_root(root)?;

    let project_file = resolve_safe_workspace_path(&canonical_root, "simmock.project.json")?;
    if !project_file.exists() {
        return Err(DesktopHostError::not_found(
            format!("项目清单文件 `{}`", project_file.display()),
            format!("Project manifest file `{}`", project_file.display()),
        ));
    }
    if !project_file.is_file() {
        return Err(invalid_workspace_path_error(
            "工作区 `simmock.project.json` 不是普通文件",
            "Workspace `simmock.project.json` is not a regular file",
        ));
    }

    let raw_manifest = read_text_file_limited(&project_file, "simmock.project.json")?;
    let raw_value: Value = serde_json::from_str(&raw_manifest).map_err(|err| {
        DesktopHostError::new(
            "desktop.invalid_json",
            format!("项目清单 `simmock.project.json` JSON 解析失败：{err}"),
            format!("Failed to parse project manifest `simmock.project.json`: {err}"),
        )
    })?;

    // Detect monolithic single-file compatibility layout: `simmock.project.json` contains an
    // `"apis"` array and no split `apis/` directory exists.
    let apis_dir_candidate = canonical_root.join("apis");
    let has_split_apis_dir = match fs::symlink_metadata(&apis_dir_candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                ensure_symlink_contained(&canonical_root, &apis_dir_candidate, "apis")?;
            }
            apis_dir_candidate.is_dir()
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            return Err(DesktopHostError::io(
                "无法检查工作区 apis 目录",
                "Failed to inspect workspace apis directory",
                err,
            ));
        }
    };

    if raw_value.get("apis").and_then(Value::as_array).is_some() && !has_split_apis_dir {
        validate_project_json_secrets(&raw_value).map_err(DesktopHostError::from)?;
        validate_no_smp_tokens_in_json(&raw_value, "simmock.project.json")?;
        let project: SimMockProjectEnvelope = serde_json::from_value(raw_value).map_err(|err| {
            DesktopHostError::new(
                "desktop.invalid_json",
                format!("单文件项目契约 `simmock.project.json` 反序列化失败：{err}"),
                format!("Failed to deserialize monolithic `simmock.project.json`: {err}"),
            )
        })?;
        validate_project_secrets(&project).map_err(DesktopHostError::from)?;
        validate_project_directory_paths(&project.directories, &project.apis)?;
        validate_assets_manifest_paths(&canonical_root, &project.assets_manifest)?;

        let mut parse_errors = Vec::new();
        let proto_sources =
            load_manifest_proto_sources(&canonical_root, &project, &mut parse_errors)?;
        return Ok(WorkspaceLoadResult {
            project,
            parse_errors,
            proto_sources,
            layout: WorkspaceLayoutKind::MonolithicFile,
        });
    }

    // Split directory layout.
    validate_no_smp_tokens_in_json(&raw_value, "simmock.project.json")?;
    let manifest: ProjectManifestFile = serde_json::from_value(raw_value).map_err(|err| {
        DesktopHostError::new(
            "desktop.invalid_json",
            format!("项目清单 `simmock.project.json` 字段解析失败：{err}"),
            format!("Failed to deserialize project manifest `simmock.project.json`: {err}"),
        )
    })?;
    if manifest.format != PROJECT_FORMAT {
        return Err(DesktopHostError::new(
            "protocol.invalid_format",
            format!(
                "项目清单 format 非法：期望 `{PROJECT_FORMAT}`，实际为 `{}`",
                manifest.format
            ),
            format!(
                "Invalid project manifest format: expected `{PROJECT_FORMAT}`, got `{}`",
                manifest.format
            ),
        ));
    }
    for dir in &manifest.directories {
        let _ = sanitize_logical_directory_segments(dir)?;
    }

    let mut parse_errors = Vec::new();
    let environments = load_split_environments(&canonical_root, &mut parse_errors)?;
    let bank = load_split_bank(&canonical_root, &mut parse_errors)?;
    let apis = load_split_apis(&canonical_root, &mut parse_errors)?;
    let scenarios = load_split_scenarios(&canonical_root, &mut parse_errors)?;
    let load_plans = load_split_load_plans(&canonical_root, &mut parse_errors)?;
    let assets_manifest = load_split_assets_manifest(&canonical_root, &mut parse_errors)?;

    validate_project_directory_paths(&manifest.directories, &apis)?;
    validate_assets_manifest_paths(&canonical_root, &assets_manifest)?;

    let project = SimMockProjectEnvelope {
        format: manifest.format,
        exported_at: manifest.exported_at,
        project: manifest.project,
        directories: manifest.directories,
        environments,
        apis,
        bank,
        scenarios,
        load_plans,
        assets_manifest,
    };

    let proto_sources = load_manifest_proto_sources(&canonical_root, &project, &mut parse_errors)?;

    Ok(WorkspaceLoadResult {
        project,
        parse_errors,
        proto_sources,
        layout: WorkspaceLayoutKind::SplitDirectory,
    })
}

fn load_split_environments(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<EnvironmentSpec>, DesktopHostError> {
    let files = collect_flat_files_with_suffix(canonical_root, "environments", ".env.json")?;
    let mut environments = Vec::new();

    for (rel_path, abs_path) in files {
        let value = match read_and_parse_json_value(&abs_path, &rel_path) {
            Ok(val) => val,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path,
                    error: err,
                });
                continue;
            }
        };
        if let Err(err) = validate_no_smp_tokens_in_json(&value, &rel_path) {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel_path,
                error: err,
            });
            continue;
        }
        let env: EnvironmentSpec = match serde_json::from_value(value) {
            Ok(item) => item,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path.clone(),
                    error: invalid_json_error(&rel_path, err),
                });
                continue;
            }
        };
        if let Err(err) = validate_single_environment_secrets(&env) {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel_path,
                error: err,
            });
            continue;
        }
        environments.push(env);
    }

    Ok(environments)
}

fn load_split_bank(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<BankSpec, DesktopHostError> {
    let mut bank = BankSpec::default();

    if let Some(ds_path) = resolve_optional_existing_file(canonical_root, "bank/datasources.json")?
    {
        let rel = "bank/datasources.json";
        match read_and_parse_json_value(&ds_path, rel) {
            Ok(val) => {
                let wrapped = json!({ "bank": { "datasources": val } });
                if let Err(err) = validate_project_json_secrets(&wrapped)
                    .map_err(DesktopHostError::from)
                    .and_then(|()| validate_no_smp_tokens_in_json(&wrapped, rel))
                {
                    parse_errors.push(WorkspaceParseError {
                        relative_path: rel.to_string(),
                        error: err,
                    });
                } else {
                    let ds_val = wrapped
                        .get("bank")
                        .and_then(|b| b.get("datasources"))
                        .cloned()
                        .unwrap_or(Value::Array(Vec::new()));
                    match serde_json::from_value::<Vec<DataSourceSpec>>(ds_val) {
                        Ok(list) => match validate_datasources_secrets(&list) {
                            Ok(()) => bank.datasources = list,
                            Err(err) => parse_errors.push(WorkspaceParseError {
                                relative_path: rel.to_string(),
                                error: err,
                            }),
                        },
                        Err(err) => parse_errors.push(WorkspaceParseError {
                            relative_path: rel.to_string(),
                            error: invalid_json_error(rel, err),
                        }),
                    }
                }
            }
            Err(err) => parse_errors.push(WorkspaceParseError {
                relative_path: rel.to_string(),
                error: err,
            }),
        }
    }

    if let Some(vars_path) = resolve_optional_existing_file(canonical_root, "bank/variables.json")?
    {
        let rel = "bank/variables.json";
        match read_and_parse_json_value(&vars_path, rel) {
            Ok(val) => {
                if let Err(err) = validate_no_smp_tokens_in_json(&val, rel) {
                    parse_errors.push(WorkspaceParseError {
                        relative_path: rel.to_string(),
                        error: err,
                    });
                } else {
                    match serde_json::from_value::<Vec<BankVariableSpec>>(val) {
                        Ok(list) => match validate_bank_variables_secrets(&list) {
                            Ok(()) => bank.variables = list,
                            Err(err) => parse_errors.push(WorkspaceParseError {
                                relative_path: rel.to_string(),
                                error: err,
                            }),
                        },
                        Err(err) => parse_errors.push(WorkspaceParseError {
                            relative_path: rel.to_string(),
                            error: invalid_json_error(rel, err),
                        }),
                    }
                }
            }
            Err(err) => parse_errors.push(WorkspaceParseError {
                relative_path: rel.to_string(),
                error: err,
            }),
        }
    }

    if let Some(ops_path) = resolve_optional_existing_file(canonical_root, "bank/operations.json")?
    {
        let rel = "bank/operations.json";
        match read_and_parse_json_value(&ops_path, rel) {
            Ok(val) => {
                if let Err(err) = validate_no_smp_tokens_in_json(&val, rel) {
                    parse_errors.push(WorkspaceParseError {
                        relative_path: rel.to_string(),
                        error: err,
                    });
                } else {
                    match serde_json::from_value::<Vec<BankOperationSpec>>(val) {
                        Ok(list) => bank.operations = list,
                        Err(err) => parse_errors.push(WorkspaceParseError {
                            relative_path: rel.to_string(),
                            error: invalid_json_error(rel, err),
                        }),
                    }
                }
            }
            Err(err) => parse_errors.push(WorkspaceParseError {
                relative_path: rel.to_string(),
                error: err,
            }),
        }
    }

    Ok(bank)
}

fn load_split_apis(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<ApiSpec>, DesktopHostError> {
    let Some(apis_dir) = resolve_optional_existing_dir(canonical_root, "apis")? else {
        return Ok(Vec::new());
    };
    let canonical_apis_root = fs::canonicalize(&apis_dir).map_err(|err| {
        DesktopHostError::io(
            "无法解析工作区 apis 根目录",
            "Failed to resolve workspace apis root directory",
            err,
        )
    })?;

    let mut api_files = Vec::new();
    let mut visited_dirs = HashSet::new();
    visited_dirs.insert(canonical_apis_root.clone());
    collect_recursive_api_files(
        canonical_root,
        &canonical_apis_root,
        &canonical_apis_root,
        &mut visited_dirs,
        &mut api_files,
    )?;
    api_files.sort_by(|(a, _), (b, _)| a.cmp(b));

    let mut loaded: Vec<(i32, String, ApiSpec)> = Vec::new();
    for (rel_path, abs_path) in api_files {
        let value = match read_and_parse_json_value(&abs_path, &rel_path) {
            Ok(val) => val,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path,
                    error: err,
                });
                continue;
            }
        };
        if let Err(err) = validate_no_smp_tokens_in_json(&value, &rel_path) {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel_path,
                error: err,
            });
            continue;
        }
        let api_file: ApiFileSpec = match serde_json::from_value(value) {
            Ok(spec) => spec,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path.clone(),
                    error: invalid_json_error(&rel_path, err),
                });
                continue;
            }
        };

        let stubs_rel_dir = rel_path
            .strip_suffix(".api.json")
            .map(|prefix| format!("{prefix}.stubs"));
        let examples = match stubs_rel_dir {
            Some(ref stubs_rel) => {
                if let Some(stubs_abs) = resolve_optional_existing_dir(canonical_root, stubs_rel)? {
                    load_stubs_from_dir(canonical_root, stubs_rel, &stubs_abs, parse_errors)?
                } else {
                    api_file.examples
                }
            }
            None => api_file.examples,
        };

        let api = ApiSpec {
            protocol: api_file.protocol,
            directory_path: api_file.directory_path,
            method: api_file.method,
            path: api_file.path,
            match_type: api_file.match_type,
            priority: api_file.priority,
            name: api_file.name,
            description: api_file.description,
            sort_order: api_file.sort_order,
            pre_steps: api_file.pre_steps,
            post_steps: api_file.post_steps,
            grpc: api_file.grpc,
            assertions: api_file.assertions,
            examples,
        };
        loaded.push((api.sort_order, rel_path, api));
    }

    loaded.sort_by(|(ord_a, rel_a, _), (ord_b, rel_b, _)| {
        ord_a.cmp(ord_b).then_with(|| rel_a.cmp(rel_b))
    });

    Ok(loaded.into_iter().map(|(_, _, api)| api).collect())
}

fn load_stubs_from_dir(
    canonical_root: &Path,
    stubs_rel_dir: &str,
    stubs_abs_dir: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<ExampleStub>, DesktopHostError> {
    let mut entries = Vec::new();
    for entry_res in fs::read_dir(stubs_abs_dir).map_err(|err| {
        DesktopHostError::io(
            format!("无法读取 Stub 目录 `{stubs_rel_dir}`"),
            format!("Failed to read stub directory `{stubs_rel_dir}`"),
            err,
        )
    })? {
        let entry = entry_res.map_err(|err| {
            DesktopHostError::io(
                format!("读取 Stub 目录项失败 `{stubs_rel_dir}`"),
                format!("Failed to read entry in stub directory `{stubs_rel_dir}`"),
                err,
            )
        })?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".meta.json") {
            continue;
        }
        let meta_rel = format!("{stubs_rel_dir}/{name}");
        let meta_abs = entry.path();
        ensure_path_contained_for_read(canonical_root, &meta_abs, &meta_rel)?;
        entries.push((meta_rel, meta_abs));
    }

    entries.sort_by(|(a, _), (b, _)| a.cmp(b));

    let mut stubs = Vec::new();
    for (meta_rel, meta_abs) in entries {
        let value = match read_and_parse_json_value(&meta_abs, &meta_rel) {
            Ok(val) => val,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: meta_rel,
                    error: err,
                });
                continue;
            }
        };
        if let Err(err) = validate_no_smp_tokens_in_json(&value, &meta_rel) {
            parse_errors.push(WorkspaceParseError {
                relative_path: meta_rel,
                error: err,
            });
            continue;
        }
        let mut meta: StubMetaFile = match serde_json::from_value(value) {
            Ok(item) => item,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: meta_rel.clone(),
                    error: invalid_json_error(&meta_rel, err),
                });
                continue;
            }
        };

        if let Some(ref template_name) = meta.template_file {
            validate_single_filename(template_name, &meta_rel)?;
            let tpl_rel = format!("{stubs_rel_dir}/{template_name}");
            let tpl_abs = resolve_safe_workspace_path(canonical_root, &tpl_rel)?;
            if !tpl_abs.exists() {
                parse_errors.push(WorkspaceParseError {
                    relative_path: tpl_rel.clone(),
                    error: DesktopHostError::not_found(
                        format!("Stub 模板文件 `{tpl_rel}`"),
                        format!("Stub template file `{tpl_rel}`"),
                    ),
                });
                continue;
            }
            if !tpl_abs.is_file() {
                return Err(invalid_workspace_path_error(
                    format!("Stub 模板路径 `{tpl_rel}` 不是普通文件"),
                    format!("Stub template path `{tpl_rel}` is not a regular file"),
                ));
            }
            let body = match read_text_file_limited(&tpl_abs, &tpl_rel) {
                Ok(text) => text,
                Err(err) => {
                    parse_errors.push(WorkspaceParseError {
                        relative_path: tpl_rel,
                        error: err,
                    });
                    continue;
                }
            };
            if let Err(err) = validate_no_smp_tokens_in_str(&body, &tpl_rel) {
                parse_errors.push(WorkspaceParseError {
                    relative_path: tpl_rel,
                    error: err,
                });
                continue;
            }
            meta.stub.response_body = body;
        }

        stubs.push(meta.stub);
    }

    Ok(stubs)
}

fn load_split_scenarios(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<ScenarioSpec>, DesktopHostError> {
    let files = collect_flat_files_with_suffix(canonical_root, "scenarios", ".scenario.json")?;
    let mut scenarios = Vec::new();
    for (rel_path, abs_path) in files {
        let value = match read_and_parse_json_value(&abs_path, &rel_path) {
            Ok(val) => val,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path,
                    error: err,
                });
                continue;
            }
        };
        if let Err(err) = validate_no_smp_tokens_in_json(&value, &rel_path) {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel_path,
                error: err,
            });
            continue;
        }
        match serde_json::from_value::<ScenarioSpec>(value) {
            Ok(item) => scenarios.push(item),
            Err(err) => parse_errors.push(WorkspaceParseError {
                relative_path: rel_path.clone(),
                error: invalid_json_error(&rel_path, err),
            }),
        }
    }
    Ok(scenarios)
}

fn load_split_load_plans(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<LoadPlanSpec>, DesktopHostError> {
    let files = collect_flat_files_with_suffix(canonical_root, "load_plans", ".load.json")?;
    let mut plans = Vec::new();
    for (rel_path, abs_path) in files {
        let value = match read_and_parse_json_value(&abs_path, &rel_path) {
            Ok(val) => val,
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: rel_path,
                    error: err,
                });
                continue;
            }
        };
        if let Err(err) = validate_no_smp_tokens_in_json(&value, &rel_path) {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel_path,
                error: err,
            });
            continue;
        }
        match serde_json::from_value::<LoadPlanSpec>(value) {
            Ok(item) => plans.push(item),
            Err(err) => parse_errors.push(WorkspaceParseError {
                relative_path: rel_path.clone(),
                error: invalid_json_error(&rel_path, err),
            }),
        }
    }
    Ok(plans)
}

fn load_split_assets_manifest(
    canonical_root: &Path,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<Vec<AssetManifestEntry>, DesktopHostError> {
    let Some(path) = resolve_optional_existing_file(canonical_root, "assets/assets.json")? else {
        return Ok(Vec::new());
    };
    let rel = "assets/assets.json";
    let value = match read_and_parse_json_value(&path, rel) {
        Ok(val) => val,
        Err(err) => {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel.to_string(),
                error: err,
            });
            return Ok(Vec::new());
        }
    };
    if let Err(err) = validate_no_smp_tokens_in_json(&value, rel) {
        parse_errors.push(WorkspaceParseError {
            relative_path: rel.to_string(),
            error: err,
        });
        return Ok(Vec::new());
    }
    match serde_json::from_value::<Vec<AssetManifestEntry>>(value) {
        Ok(entries) => Ok(entries),
        Err(err) => {
            parse_errors.push(WorkspaceParseError {
                relative_path: rel.to_string(),
                error: invalid_json_error(rel, err),
            });
            Ok(Vec::new())
        }
    }
}

fn validate_assets_manifest_paths(
    canonical_root: &Path,
    entries: &[AssetManifestEntry],
) -> Result<(), DesktopHostError> {
    for entry in entries {
        let _ = resolve_safe_workspace_path(canonical_root, &entry.relative_path)?;
    }
    Ok(())
}

fn validate_project_directory_paths(
    directories: &[String],
    apis: &[ApiSpec],
) -> Result<(), DesktopHostError> {
    for dir in directories {
        let _ = sanitize_logical_directory_segments(dir)?;
    }
    for api in apis {
        let _ = sanitize_logical_directory_segments(&api.directory_path)?;
    }
    Ok(())
}

fn load_manifest_proto_sources(
    canonical_root: &Path,
    project: &SimMockProjectEnvelope,
    parse_errors: &mut Vec<WorkspaceParseError>,
) -> Result<BTreeMap<String, String>, DesktopHostError> {
    let mut proto_sources = BTreeMap::new();
    for entry in project
        .assets_manifest
        .iter()
        .filter(|item| item.kind == AssetKind::Proto)
    {
        // Hard-reject path traversal or escaping/broken symlinks.
        let resolved = resolve_safe_workspace_path(canonical_root, &entry.relative_path)?;

        match fs::symlink_metadata(&resolved) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: entry.relative_path.clone(),
                    error: DesktopHostError::not_found(
                        format!("Proto 资源文件 `{}`", entry.relative_path),
                        format!("Proto asset file `{}`", entry.relative_path),
                    ),
                });
                continue;
            }
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: entry.relative_path.clone(),
                    error: DesktopHostError::io(
                        format!("无法检查 Proto 资源 `{}`", entry.relative_path),
                        format!("Failed to inspect proto asset `{}`", entry.relative_path),
                        err,
                    ),
                });
                continue;
            }
            Ok(_) => {}
        }

        if !resolved.is_file() {
            parse_errors.push(WorkspaceParseError {
                relative_path: entry.relative_path.clone(),
                error: invalid_workspace_path_error(
                    format!("Proto 资源 `{}` 不是普通文件", entry.relative_path),
                    format!("Proto asset `{}` is not a regular file", entry.relative_path),
                ),
            });
            continue;
        }

        match read_text_file_limited(&resolved, &entry.relative_path) {
            Ok(text) => {
                proto_sources.insert(entry.relative_path.clone(), text);
            }
            Err(err) => {
                parse_errors.push(WorkspaceParseError {
                    relative_path: entry.relative_path.clone(),
                    error: err,
                });
            }
        }
    }

    Ok(proto_sources)
}

fn canonicalize_workspace_root(root: &Path) -> Result<PathBuf, DesktopHostError> {
    let canonical = fs::canonicalize(root).map_err(|err| {
        DesktopHostError::io(
            format!("无法解析工作区根目录 `{}`", root.display()),
            format!("Failed to resolve workspace root `{}`", root.display()),
            err,
        )
    })?;
    if !canonical.is_dir() {
        return Err(invalid_workspace_path_error(
            format!("工作区路径 `{}` 不是目录", root.display()),
            format!("Workspace path `{}` is not a directory", root.display()),
        ));
    }
    Ok(canonical)
}

fn resolve_clean_relative_under_canonical_root(
    canonical_root: &Path,
    clean_rel: &Path,
    display_rel: &str,
) -> Result<PathBuf, DesktopHostError> {
    let mut current = canonical_root.to_path_buf();
    for component in clean_rel.components() {
        if let Component::Normal(seg) = component {
            current.push(seg);
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        ensure_symlink_contained(canonical_root, &current, display_rel)?;
                    } else if let Ok(resolved) = fs::canonicalize(&current) {
                        if !resolved.starts_with(canonical_root) {
                            return Err(invalid_workspace_path_error(
                                format!("检测到工作区路径 `{display_rel}` 逃逸出根目录"),
                                format!(
                                    "Workspace path `{display_rel}` escapes root directory"
                                ),
                            ));
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    // Remaining components do not exist yet, and every existing ancestor is contained.
                    return Ok(canonical_root.join(clean_rel));
                }
                Err(err) => {
                    return Err(DesktopHostError::io(
                        format!("无法检查工作区路径 `{display_rel}`"),
                        format!("Failed to inspect workspace path `{display_rel}`"),
                        err,
                    ));
                }
            }
        }
    }

    if current.exists() {
        let resolved = fs::canonicalize(&current).map_err(|err| {
            invalid_workspace_path_error(
                format!("无法安全解析工作区路径 `{display_rel}`：{err}"),
                format!("Failed to safely resolve workspace path `{display_rel}`: {err}"),
            )
        })?;
        if !resolved.starts_with(canonical_root) {
            return Err(invalid_workspace_path_error(
                format!("检测到工作区路径 `{display_rel}` 符号链接逃逸出根目录"),
                format!("Workspace path `{display_rel}` symlink escape rejected"),
            ));
        }
    }

    Ok(current)
}

fn ensure_symlink_contained(
    canonical_root: &Path,
    candidate: &Path,
    display_rel: &str,
) -> Result<PathBuf, DesktopHostError> {
    let resolved = fs::canonicalize(candidate).map_err(|err| {
        invalid_workspace_path_error(
            format!("检测到悬空或不可解析的符号链接 `{display_rel}`：{err}"),
            format!("Broken or unresolvable symlink rejected at `{display_rel}`: {err}"),
        )
    })?;
    if !resolved.starts_with(canonical_root) {
        return Err(invalid_workspace_path_error(
            format!("检测到符号链接 `{display_rel}` 逃逸出工作区根目录，已拒绝访问"),
            format!("Symlink `{display_rel}` escapes workspace root and was rejected"),
        ));
    }
    Ok(resolved)
}

fn ensure_path_contained_for_read(
    canonical_root: &Path,
    candidate: &Path,
    display_rel: &str,
) -> Result<(), DesktopHostError> {
    let meta = fs::symlink_metadata(candidate).map_err(|err| {
        DesktopHostError::io(
            format!("无法读取工作区路径元数据 `{display_rel}`"),
            format!("Failed to inspect workspace metadata `{display_rel}`"),
            err,
        )
    })?;
    if meta.file_type().is_symlink() {
        let _ = ensure_symlink_contained(canonical_root, candidate, display_rel)?;
    } else {
        let resolved = fs::canonicalize(candidate).map_err(|err| {
            invalid_workspace_path_error(
                format!("无法解析工作区路径 `{display_rel}`：{err}"),
                format!("Failed to resolve workspace path `{display_rel}`: {err}"),
            )
        })?;
        if !resolved.starts_with(canonical_root) {
            return Err(invalid_workspace_path_error(
                format!("检测到工作区路径 `{display_rel}` 越界"),
                format!("Workspace path `{display_rel}` escapes root directory"),
            ));
        }
    }
    Ok(())
}

fn resolve_optional_existing_file(
    canonical_root: &Path,
    rel: &str,
) -> Result<Option<PathBuf>, DesktopHostError> {
    let path = resolve_safe_workspace_path(canonical_root, rel)?;
    match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(DesktopHostError::io(
            format!("无法检查文件 `{rel}`"),
            format!("Failed to inspect file `{rel}`"),
            err,
        )),
        Ok(_) => {
            if !path.is_file() {
                return Err(invalid_workspace_path_error(
                    format!("工作区路径 `{rel}` 不是普通文件"),
                    format!("Workspace path `{rel}` is not a regular file"),
                ));
            }
            Ok(Some(path))
        }
    }
}

fn resolve_optional_existing_dir(
    canonical_root: &Path,
    rel: &str,
) -> Result<Option<PathBuf>, DesktopHostError> {
    let path = resolve_safe_workspace_path(canonical_root, rel)?;
    match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(DesktopHostError::io(
            format!("无法检查目录 `{rel}`"),
            format!("Failed to inspect directory `{rel}`"),
            err,
        )),
        Ok(_) => {
            if !path.is_dir() {
                return Err(invalid_workspace_path_error(
                    format!("工作区路径 `{rel}` 不是目录"),
                    format!("Workspace path `{rel}` is not a directory"),
                ));
            }
            Ok(Some(path))
        }
    }
}

fn collect_flat_files_with_suffix(
    canonical_root: &Path,
    dir_rel: &str,
    suffix: &str,
) -> Result<Vec<(String, PathBuf)>, DesktopHostError> {
    let Some(dir_abs) = resolve_optional_existing_dir(canonical_root, dir_rel)? else {
        return Ok(Vec::new());
    };
    let mut files = Vec::new();
    for entry_res in fs::read_dir(&dir_abs).map_err(|err| {
        DesktopHostError::io(
            format!("无法读取目录 `{dir_rel}`"),
            format!("Failed to read directory `{dir_rel}`"),
            err,
        )
    })? {
        let entry = entry_res.map_err(|err| {
            DesktopHostError::io(
                format!("读取目录项失败 `{dir_rel}`"),
                format!("Failed to read directory entry in `{dir_rel}`"),
                err,
            )
        })?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(suffix) {
            continue;
        }
        let rel = format!("{dir_rel}/{name}");
        let abs = entry.path();
        ensure_path_contained_for_read(canonical_root, &abs, &rel)?;
        if abs.is_file() {
            files.push((rel, abs));
        }
    }
    files.sort_by(|(a, _), (b, _)| a.cmp(b));
    Ok(files)
}

fn collect_recursive_api_files(
    canonical_root: &Path,
    canonical_apis_root: &Path,
    dir: &Path,
    visited_dirs: &mut HashSet<PathBuf>,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), DesktopHostError> {
    let mut entries = Vec::new();
    for entry_res in fs::read_dir(dir).map_err(|err| {
        DesktopHostError::io(
            format!("无法遍历 API 目录 `{}`", dir.display()),
            format!("Failed to traverse API directory `{}`", dir.display()),
            err,
        )
    })? {
        let entry = entry_res.map_err(|err| {
            DesktopHostError::io(
                format!("无法读取 API 目录项 `{}`", dir.display()),
                format!("Failed to read API directory entry `{}`", dir.display()),
                err,
            )
        })?;
        entries.push(entry.path());
    }
    entries.sort();

    for path in entries {
        let rel_path = path
            .strip_prefix(canonical_root)
            .map(path_to_slash_string)
            .unwrap_or_else(|_| path.display().to_string());
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            DesktopHostError::io(
                format!("无法读取 API 路径元数据 `{rel_path}`"),
                format!("Failed to inspect API path metadata `{rel_path}`"),
                err,
            )
        })?;
        ensure_path_contained_for_read(canonical_root, &path, &rel_path)?;

        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();

        if meta.file_type().is_symlink() {
            if path.is_dir() {
                return Err(invalid_workspace_path_error(
                    format!(
                        "检测到 API 目录下存在符号链接目录 `{rel_path}`，为防止循环递归或目录越界已拒绝"
                    ),
                    format!(
                        "Directory symlink `{rel_path}` inside apis/ is rejected to prevent recursive loops or directory escape"
                    ),
                ));
            }
            if path.is_file() && file_name.ends_with(".api.json") {
                out.push((rel_path, path));
            }
            continue;
        }

        if meta.is_dir() {
            if file_name.ends_with(".stubs") {
                continue;
            }
            let canonical_dir = fs::canonicalize(&path).map_err(|err| {
                invalid_workspace_path_error(
                    format!("无法解析 API 子目录 `{rel_path}`：{err}"),
                    format!("Failed to resolve API subdirectory `{rel_path}`: {err}"),
                )
            })?;
            if !canonical_dir.starts_with(canonical_apis_root) {
                return Err(invalid_workspace_path_error(
                    format!("检测到 API 子目录 `{rel_path}` 逃逸出 apis/ 根目录"),
                    format!("API subdirectory `{rel_path}` escapes apis/ root directory"),
                ));
            }
            if !visited_dirs.insert(canonical_dir) {
                return Err(invalid_workspace_path_error(
                    format!("检测到 API 目录循环引用 `{rel_path}`"),
                    format!("Recursive API directory cycle detected at `{rel_path}`"),
                ));
            }
            collect_recursive_api_files(
                canonical_root,
                canonical_apis_root,
                &path,
                visited_dirs,
                out,
            )?;
        } else if meta.is_file() && file_name.ends_with(".api.json") {
            out.push((rel_path, path));
        }
    }

    Ok(())
}

fn read_text_file_limited(path: &Path, display_rel: &str) -> Result<String, DesktopHostError> {
    let file = fs::File::open(path).map_err(|err| {
        DesktopHostError::io(
            format!("无法打开工作区文件 `{display_rel}`"),
            format!("Failed to open workspace file `{display_rel}`"),
            err,
        )
    })?;
    let mut bytes = Vec::new();
    let limit = (DEFAULT_MAX_RESPONSE_BYTES as u64).saturating_add(1);
    file.take(limit).read_to_end(&mut bytes).map_err(|err| {
        DesktopHostError::io(
            format!("无法读取工作区文件 `{display_rel}`"),
            format!("Failed to read workspace file `{display_rel}`"),
            err,
        )
    })?;

    if bytes.len() > DEFAULT_MAX_RESPONSE_BYTES {
        return Err(DesktopHostError::new(
            "desktop.asset_too_large",
            format!(
                "工作区文件 `{display_rel}` 超过最大允许大小（{DEFAULT_MAX_RESPONSE_BYTES} 字节）"
            ),
            format!(
                "Workspace file `{display_rel}` exceeds maximum allowed size ({DEFAULT_MAX_RESPONSE_BYTES} bytes)"
            ),
        ));
    }

    String::from_utf8(bytes).map_err(|err| {
        DesktopHostError::new(
            "desktop.invalid_asset",
            format!("工作区文件 `{display_rel}` 不是有效的 UTF-8 文本：{err}"),
            format!("Workspace file `{display_rel}` is not valid UTF-8 text: {err}"),
        )
    })
}

fn read_and_parse_json_value(path: &Path, display_rel: &str) -> Result<Value, DesktopHostError> {
    let raw = read_text_file_limited(path, display_rel)?;
    serde_json::from_str(&raw).map_err(|err| invalid_json_error(display_rel, err))
}

fn validate_single_environment_secrets(env: &EnvironmentSpec) -> Result<(), DesktopHostError> {
    for var in &env.variables {
        if var.is_secret && var.default_value.is_some() {
            return Err(DesktopHostError::new(
                "protocol.secret_plaintext_forbidden",
                format!(
                    "环境变量 `{}.{}` 标记为密钥，禁止包含明文 default_value",
                    env.slug, var.key
                ),
                format!(
                    "Environment variable `{}.{}` is marked as secret and must not carry a plaintext default_value",
                    env.slug, var.key
                ),
            ));
        }
    }
    Ok(())
}

fn validate_bank_variables_secrets(vars: &[BankVariableSpec]) -> Result<(), DesktopHostError> {
    for var in vars {
        if var.is_secret && var.value.is_some() {
            return Err(DesktopHostError::new(
                "protocol.secret_plaintext_forbidden",
                format!(
                    "数据银行变量 `{}` 标记为密钥，禁止包含明文 value",
                    var.key
                ),
                format!(
                    "Bank variable `{}` is marked as secret and must not carry a plaintext value",
                    var.key
                ),
            ));
        }
    }
    Ok(())
}

fn validate_datasources_secrets(datasources: &[DataSourceSpec]) -> Result<(), DesktopHostError> {
    let mut probe = create_default_project("probe", "probe", 8787);
    probe.bank.datasources = datasources.to_vec();
    validate_project_secrets(&probe).map_err(DesktopHostError::from)
}

fn validate_no_smp_tokens_in_json(value: &Value, display_rel: &str) -> Result<(), DesktopHostError> {
    match value {
        Value::String(s) => validate_no_smp_tokens_in_str(s, display_rel),
        Value::Array(items) => {
            for item in items {
                validate_no_smp_tokens_in_json(item, display_rel)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (k, v) in map {
                validate_no_smp_tokens_in_str(k, display_rel)?;
                validate_no_smp_tokens_in_json(v, display_rel)?;
            }
            Ok(())
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
    }
}

fn validate_no_smp_tokens_in_str(text: &str, display_rel: &str) -> Result<(), DesktopHostError> {
    if contains_raw_smp_token(text) {
        return Err(DesktopHostError::new(
            "protocol.secret_plaintext_forbidden",
            format!(
                "在 `{display_rel}` 中检测到明文 `smp_` 项目令牌，禁止写入或加载纯文本工作区"
            ),
            format!(
                "Plaintext `smp_` project token detected in `{display_rel}`; plaintext tokens are forbidden in workspace files"
            ),
        ));
    }
    Ok(())
}

fn contains_raw_smp_token(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if input[i..].starts_with("smp_") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let mut end = i + 4;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric()
                        || matches!(bytes[end], b'.' | b'_' | b'-'))
                {
                    end += 1;
                }
                if end - (i + 4) >= 4 {
                    return true;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or_default();
        i += ch.len_utf8();
    }
    false
}

fn sanitize_logical_directory_segments(directory_path: &str) -> Result<Vec<String>, DesktopHostError> {
    if directory_path.contains('\0') || directory_path.contains('\\') {
        return Err(invalid_workspace_path_error(
            format!("非法的接口目录路径 `{directory_path}`：禁止反斜杠或 NUL 字符"),
            format!(
                "Invalid API directory path `{directory_path}`: backslashes and NUL bytes are forbidden"
            ),
        ));
    }

    let trimmed = directory_path.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let mut segments = Vec::new();
    for (idx, raw_seg) in trimmed.split('/').enumerate() {
        let seg = raw_seg.trim();
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || (idx == 0 && has_drive_prefix(seg)) {
            return Err(invalid_workspace_path_error(
                format!("检测到非法接口目录路径段 `{directory_path}`，已拒绝"),
                format!("Invalid API directory path segment rejected in `{directory_path}`"),
            ));
        }
        let sanitized = sanitize_dir_segment(seg);
        if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
            return Err(invalid_workspace_path_error(
                format!("接口目录路径 `{directory_path}` 规范化后为空或非法"),
                format!("API directory path `{directory_path}` normalized to an invalid segment"),
            ));
        }
        segments.push(sanitized);
    }

    Ok(segments)
}

fn sanitize_dir_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for ch in seg.chars() {
        if ch.is_control() || matches!(ch, ':' | '*' | '?' | '"' | '<' | '>' | '|' | '/' | '\\') {
            out.push('-');
        } else {
            out.push(ch);
        }
    }
    out.trim_matches(|c| c == '.' || c == ' ').to_string()
}

fn validate_single_filename(name: &str, context_rel: &str) -> Result<(), DesktopHostError> {
    if name.is_empty()
        || name.contains('\0')
        || name.contains('/')
        || name.contains('\\')
        || name == "."
        || name == ".."
        || has_drive_prefix(name)
    {
        return Err(invalid_workspace_path_error(
            format!("`{context_rel}` 引用的模板文件名 `{name}` 非法或包含路径穿越"),
            format!(
                "Invalid template filename `{name}` referenced in `{context_rel}`: traversal is forbidden"
            ),
        ));
    }
    Ok(())
}

fn has_drive_prefix(seg: &str) -> bool {
    let bytes = seg.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn build_api_slug(api: &ApiSpec) -> String {
    let method_part = if api.method.trim().is_empty() {
        match api.protocol {
            ProtocolKind::Http => "http",
            ProtocolKind::Graphql => "graphql",
            ProtocolKind::Sse => "sse",
            ProtocolKind::Websocket => "ws",
            ProtocolKind::Grpc => "grpc",
        }
    } else {
        api.method.trim()
    };
    let path_or_name = if !api.path.trim().is_empty() {
        api.path.trim()
    } else {
        api.name.trim()
    };
    slugify_filename(&format!("{method_part}-{path_or_name}"), "api")
}

fn slugify_filename(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_SLUG_LEN));
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= MAX_SLUG_LEN {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        fallback.to_string()
    } else {
        out
    }
}

fn disambiguate_slug(used: &mut HashSet<String>, base: &str) -> String {
    if used.insert(base.to_string()) {
        return base.to_string();
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

fn template_extension_for_stub(stub: &ExampleStub) -> &'static str {
    match stub.response_format.trim().to_ascii_lowercase().as_str() {
        "json" | "application/json" => "json",
        "xml" | "application/xml" | "text/xml" => "xml",
        "html" | "text/html" => "html",
        "yaml" | "yml" | "application/yaml" => "yaml",
        "csv" | "text/csv" => "csv",
        "graphql" => "graphql",
        "sse" | "text/event-stream" => "sse",
        "" => {
            let trimmed = stub.response_body.trim_start();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                "json"
            } else {
                "txt"
            }
        }
        _ => "txt",
    }
}

fn to_pretty_json_deterministic<T: Serialize>(value: &T) -> Result<String, DesktopHostError> {
    let val = serde_json::to_value(value).map_err(|err| {
        DesktopHostError::internal(
            format!("JSON 序列化失败：{err}"),
            format!("Failed to serialize JSON: {err}"),
        )
    })?;
    let sorted = sort_json_value(val);
    let mut pretty = serde_json::to_string_pretty(&sorted).map_err(|err| {
        DesktopHostError::internal(
            format!("格式化确定性 JSON 失败：{err}"),
            format!("Failed to format deterministic JSON: {err}"),
        )
    })?;
    pretty.push('\n');
    Ok(pretty)
}

fn sort_json_value(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(sort_json_value).collect()),
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            let mut sorted = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                sorted.insert(k, sort_json_value(v));
            }
            Value::Object(sorted)
        }
        other => other,
    }
}

fn ensure_dir_all_tracked(
    dir: &Path,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    if dir.exists() {
        return Ok(());
    }
    if let Some(t) = tracker {
        if let Some(parent) = dir.parent() {
            t.record_write(parent);
        }
        t.record_write(dir);
    }
    fs::create_dir_all(dir).map_err(|err| {
        DesktopHostError::io(
            format!("无法创建工作区目录 `{}`", dir.display()),
            format!("Failed to create workspace directory `{}`", dir.display()),
            err,
        )
    })?;
    if let Some(t) = tracker {
        t.record_write(dir);
    }
    Ok(())
}

pub(crate) fn atomic_write_bytes(
    target: &Path,
    bytes: &[u8],
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    let parent = target.parent().ok_or_else(|| {
        invalid_workspace_path_error(
            format!("目标文件路径 `{}` 缺少父目录", target.display()),
            format!("Target file path `{}` has no parent directory", target.display()),
        )
    })?;
    ensure_dir_all_tracked(parent, tracker)?;

    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp_path = parent.join(format!(
        ".{file_name}.{}.simmock.tmp",
        uuid::Uuid::new_v4().simple()
    ));

    if let Some(t) = tracker {
        t.record_write(parent);
        t.record_write(target);
    }

    let write_res = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(DesktopHostError::io(
            format!("写入临时文件失败 `{}`", target.display()),
            format!("Failed to write temporary file for `{}`", target.display()),
            err,
        ));
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(DesktopHostError::io(
            format!("原子替换目标文件失败 `{}`", target.display()),
            format!("Failed to atomically replace target file `{}`", target.display()),
            err,
        ));
    }

    if let Some(t) = tracker {
        t.record_write(parent);
        t.record_write(target);
    }

    Ok(())
}

fn cleanup_stale_files_in_flat_dir(
    dir: &Path,
    managed_suffix: &str,
    keep: &HashSet<PathBuf>,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    if !dir.is_dir() {
        return Ok(());
    }
    for entry_res in fs::read_dir(dir).map_err(|err| {
        DesktopHostError::io(
            format!("无法扫描目录清理陈旧文件 `{}`", dir.display()),
            format!("Failed to scan directory for stale cleanup `{}`", dir.display()),
            err,
        )
    })? {
        let entry = entry_res.map_err(|err| {
            DesktopHostError::io(
                "读取目录项失败",
                "Failed to read directory entry during cleanup",
                err,
            )
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            DesktopHostError::io(
                "检查文件元数据失败",
                "Failed to inspect file metadata during cleanup",
                err,
            )
        })?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(managed_suffix) && !keep.contains(&path) {
            if let Some(t) = tracker {
                t.record_write(dir);
                t.record_write(&path);
            }
            fs::remove_file(&path).map_err(|err| {
                DesktopHostError::io(
                    format!("清理陈旧文件失败 `{}`", path.display()),
                    format!("Failed to remove stale file `{}`", path.display()),
                    err,
                )
            })?;
            if let Some(t) = tracker {
                t.record_write(&path);
            }
        }
    }
    Ok(())
}

fn cleanup_stale_api_tree(
    apis_root: &Path,
    keep: &HashSet<PathBuf>,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    cleanup_stale_api_dir_recursive(apis_root, apis_root, keep, tracker)
}

fn cleanup_stale_api_dir_recursive(
    apis_root: &Path,
    dir: &Path,
    keep: &HashSet<PathBuf>,
    tracker: Option<&SelfWriteTracker>,
) -> Result<(), DesktopHostError> {
    if !dir.is_dir() {
        return Ok(());
    }
    let in_stubs_dir = dir
        .file_name()
        .is_some_and(|n| n.to_string_lossy().ends_with(".stubs"));

    for entry_res in fs::read_dir(dir).map_err(|err| {
        DesktopHostError::io(
            format!("无法遍历 API 目录进行清理 `{}`", dir.display()),
            format!("Failed to scan API directory for cleanup `{}`", dir.display()),
            err,
        )
    })? {
        let entry = entry_res.map_err(|err| {
            DesktopHostError::io(
                "读取 API 目录项失败",
                "Failed to read API directory entry during cleanup",
                err,
            )
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            DesktopHostError::io(
                "检查 API 文件元数据失败",
                "Failed to inspect API file metadata during cleanup",
                err,
            )
        })?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            cleanup_stale_api_dir_recursive(apis_root, &path, keep, tracker)?;
        } else if meta.is_file() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_managed = name.ends_with(".api.json")
                || (in_stubs_dir && (name.ends_with(".meta.json") || name.contains(".template.")));
            if is_managed && !keep.contains(&path) {
                if let Some(t) = tracker {
                    t.record_write(dir);
                    t.record_write(&path);
                }
                fs::remove_file(&path).map_err(|err| {
                    DesktopHostError::io(
                        format!("清理陈旧 API/Stub 文件失败 `{}`", path.display()),
                        format!("Failed to remove stale API/Stub file `{}`", path.display()),
                        err,
                    )
                })?;
                if let Some(t) = tracker {
                    t.record_write(&path);
                }
            }
        }
    }

    if dir != apis_root {
        let is_empty = fs::read_dir(dir)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if is_empty {
            if let Some(t) = tracker {
                if let Some(parent) = dir.parent() {
                    t.record_write(parent);
                }
                t.record_write(dir);
            }
            let _ = fs::remove_dir(dir);
        }
    }

    Ok(())
}

fn path_to_slash_string(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(seg) => Some(seg.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn invalid_workspace_path_error(
    zh: impl Into<String>,
    en: impl Into<String>,
) -> DesktopHostError {
    DesktopHostError::new("desktop.invalid_workspace_path", zh, en)
}

fn invalid_json_error(display_rel: &str, err: impl std::fmt::Display) -> DesktopHostError {
    DesktopHostError::new(
        "desktop.invalid_json",
        format!("工作区文件 `{display_rel}` JSON 解析失败：{err}"),
        format!("Failed to parse JSON in workspace file `{display_rel}`: {err}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use simmock_matcher::{MatchMode, MatchOperator};
    use simmock_protocol::{
        BankOperationType, BankVariableScope, CaptureRuleSpec, DataSourceType, DatasetBindingSpec,
        DatasetSharingMode, ExtractRuleSpec, GrpcCallType, LoadProfileMode, LoadProfileSpec,
        LoadStageSpec, ScenarioStepKind, SlaOperator, SlaRuleSpec, SseEventSpec, UpstreamProxySpec,
        WsFrameSpec, WsFrameType, WsIntervalPushSpec, WsOnMessageRule, WsRulesSpec,
    };

    fn sample_five_protocol_project() -> SimMockProjectEnvelope {
        let mut global_headers = BTreeMap::new();
        global_headers.insert("X-Powered-By".to_string(), "SimMock".to_string());

        let mut http_match_headers = BTreeMap::new();
        http_match_headers.insert("x-tier".to_string(), json!("vip"));

        let mut http_resp_headers = BTreeMap::new();
        http_resp_headers.insert("content-type".to_string(), "application/json".to_string());

        let mut scenario_vars = BTreeMap::new();
        scenario_vars.insert("tenant".to_string(), json!("acme"));

        SimMockProjectEnvelope {
            format: PROJECT_FORMAT.to_string(),
            exported_at: "2026-12-06T12:00:00Z".to_string(),
            project: ProjectMeta {
                code: "order-hub".to_string(),
                name: "Order Hub".to_string(),
                description: "Full five-protocol test workspace".to_string(),
                faker_locale: "zh_CN".to_string(),
                base_path: "/api".to_string(),
                default_port: 8787,
                global_headers,
                upstream_proxy: Some(UpstreamProxySpec {
                    enabled: true,
                    target_env_slug: "staging-server".to_string(),
                    record_on_miss: false,
                }),
            },
            directories: vec![
                "orders/checkout".to_string(),
                "realtime".to_string(),
                "rpc".to_string(),
            ],
            environments: vec![
                EnvironmentSpec {
                    slug: "local-mock".to_string(),
                    name: "Local Mock".to_string(),
                    scope: EnvironmentScope::Local,
                    is_default: true,
                    variables: vec![
                        EnvVariableSpec {
                            key: "BASE_URL".to_string(),
                            default_value: Some("http://127.0.0.1:8787".to_string()),
                            is_secret: false,
                            description: "Local mock endpoint".to_string(),
                        },
                        EnvVariableSpec {
                            key: "API_SECRET".to_string(),
                            default_value: None,
                            is_secret: true,
                            description: "Stored in OS keychain".to_string(),
                        },
                    ],
                },
                EnvironmentSpec {
                    slug: "staging-server".to_string(),
                    name: "Staging Server".to_string(),
                    scope: EnvironmentScope::Server,
                    is_default: false,
                    variables: vec![EnvVariableSpec {
                        key: "BASE_URL".to_string(),
                        default_value: Some("https://staging.example.internal".to_string()),
                        is_secret: false,
                        description: "Server-managed staging endpoint".to_string(),
                    }],
                },
            ],
            apis: vec![
                ApiSpec {
                    protocol: ProtocolKind::Http,
                    directory_path: "orders/checkout".to_string(),
                    method: "POST".to_string(),
                    path: "/orders/{id}".to_string(),
                    match_type: MatchType::Template,
                    priority: 10,
                    name: "Create Order".to_string(),
                    description: "HTTP endpoint with ordered stubs".to_string(),
                    sort_order: 1,
                    pre_steps: vec![ScenarioStepSpec {
                        id: "pre-1".to_string(),
                        kind: ScenarioStepKind::SetVar,
                        api_key: None,
                        operation_key: None,
                        override_body: None,
                        var_name: Some("trace_id".to_string()),
                        value: Some(json!("{{ uuid() }}")),
                        delay_ms: None,
                        extract: Vec::new(),
                        assertions: Vec::new(),
                    }],
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: vec![AssertionSpec {
                        target: "status".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(201)),
                    }],
                    examples: vec![
                        // Intentionally non-alphabetical stub names to verify index prefix ordering!
                        ExampleStub {
                            name: "vip-order".to_string(),
                            match_headers: http_match_headers,
                            match_query: BTreeMap::new(),
                            match_body: BTreeMap::new(),
                            match_mode: MatchMode::All,
                            match_path_params: BTreeMap::new(),
                            pre_steps: Vec::new(),
                            status_code: 201,
                            response_headers: http_resp_headers.clone(),
                            response_body: "{\n  \"order_id\": \"{{ req.params.id }}\",\n  \"vip\": true\n}".to_string(),
                            response_format: "json".to_string(),
                            response_delay: 15,
                            delay_strategy: "fixed".to_string(),
                            delay_min: 0,
                            delay_max: 0,
                            asset_delivery: "inline".to_string(),
                            is_recorded: false,
                            sort_order: 1,
                            is_default: false,
                            sse_events: None,
                            ws_rules: None,
                        },
                        ExampleStub {
                            name: "default-order".to_string(),
                            match_headers: BTreeMap::new(),
                            match_query: BTreeMap::new(),
                            match_body: BTreeMap::new(),
                            match_mode: MatchMode::All,
                            match_path_params: BTreeMap::new(),
                            pre_steps: Vec::new(),
                            status_code: 200,
                            response_headers: http_resp_headers.clone(),
                            response_body: "{\"ok\":true}".to_string(),
                            response_format: "json".to_string(),
                            response_delay: 0,
                            delay_strategy: "fixed".to_string(),
                            delay_min: 0,
                            delay_max: 0,
                            asset_delivery: "inline".to_string(),
                            is_recorded: false,
                            sort_order: 2,
                            is_default: true,
                            sse_events: None,
                            ws_rules: None,
                        },
                    ],
                },
                ApiSpec {
                    protocol: ProtocolKind::Graphql,
                    directory_path: "orders/checkout".to_string(),
                    method: "POST".to_string(),
                    path: "/graphql".to_string(),
                    match_type: MatchType::Exact,
                    priority: 5,
                    name: "Order GraphQL".to_string(),
                    description: "GraphQL query endpoint".to_string(),
                    sort_order: 2,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: Vec::new(),
                    examples: vec![ExampleStub {
                        name: "get-order-query".to_string(),
                        match_headers: BTreeMap::new(),
                        match_query: BTreeMap::new(),
                        match_body: BTreeMap::from([(
                            "operationName".to_string(),
                            json!("GetOrder"),
                        )]),
                        match_mode: MatchMode::All,
                        match_path_params: BTreeMap::new(),
                        pre_steps: Vec::new(),
                        status_code: 200,
                        response_headers: http_resp_headers.clone(),
                        response_body: "{\"data\":{\"order\":{\"id\":\"ord-1\"}}}".to_string(),
                        response_format: "json".to_string(),
                        response_delay: 0,
                        delay_strategy: "fixed".to_string(),
                        delay_min: 0,
                        delay_max: 0,
                        asset_delivery: "inline".to_string(),
                        is_recorded: false,
                        sort_order: 1,
                        is_default: true,
                        sse_events: None,
                        ws_rules: None,
                    }],
                },
                ApiSpec {
                    protocol: ProtocolKind::Sse,
                    directory_path: "realtime".to_string(),
                    method: "GET".to_string(),
                    path: "/events/orders".to_string(),
                    match_type: MatchType::Exact,
                    priority: 0,
                    name: "Order Events Stream".to_string(),
                    description: "SSE stream".to_string(),
                    sort_order: 3,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: Vec::new(),
                    examples: vec![ExampleStub {
                        name: "order-stream".to_string(),
                        match_headers: BTreeMap::new(),
                        match_query: BTreeMap::new(),
                        match_body: BTreeMap::new(),
                        match_mode: MatchMode::All,
                        match_path_params: BTreeMap::new(),
                        pre_steps: Vec::new(),
                        status_code: 200,
                        response_headers: BTreeMap::new(),
                        response_body: String::new(),
                        response_format: "sse".to_string(),
                        response_delay: 0,
                        delay_strategy: "fixed".to_string(),
                        delay_min: 0,
                        delay_max: 0,
                        asset_delivery: "inline".to_string(),
                        is_recorded: false,
                        sort_order: 1,
                        is_default: true,
                        sse_events: Some(vec![
                            SseEventSpec {
                                event: "created".to_string(),
                                id: Some("evt-1".to_string()),
                                delay_ms: 10,
                                data: "{\"status\":\"created\"}".to_string(),
                            },
                            SseEventSpec {
                                event: "paid".to_string(),
                                id: Some("evt-2".to_string()),
                                delay_ms: 20,
                                data: "{\"status\":\"paid\"}".to_string(),
                            },
                        ]),
                        ws_rules: None,
                    }],
                },
                ApiSpec {
                    protocol: ProtocolKind::Websocket,
                    directory_path: "realtime".to_string(),
                    method: "GET".to_string(),
                    path: "/ws/ticker".to_string(),
                    match_type: MatchType::Exact,
                    priority: 0,
                    name: "Order Ticker WS".to_string(),
                    description: "Full-duplex WebSocket endpoint".to_string(),
                    sort_order: 4,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: None,
                    assertions: Vec::new(),
                    examples: vec![ExampleStub {
                        name: "ticker-rules".to_string(),
                        match_headers: BTreeMap::new(),
                        match_query: BTreeMap::new(),
                        match_body: BTreeMap::new(),
                        match_mode: MatchMode::All,
                        match_path_params: BTreeMap::new(),
                        pre_steps: Vec::new(),
                        status_code: 101,
                        response_headers: BTreeMap::new(),
                        response_body: String::new(),
                        response_format: "json".to_string(),
                        response_delay: 0,
                        delay_strategy: "fixed".to_string(),
                        delay_min: 0,
                        delay_max: 0,
                        asset_delivery: "inline".to_string(),
                        is_recorded: false,
                        sort_order: 1,
                        is_default: true,
                        sse_events: None,
                        ws_rules: Some(WsRulesSpec {
                            on_connect: vec![WsFrameSpec {
                                frame_type: WsFrameType::Text,
                                payload: "{\"welcome\":true}".to_string(),
                            }],
                            on_message: vec![WsOnMessageRule {
                                match_operator: MatchOperator::Contains,
                                match_value: "ping".to_string(),
                                reply_delay_ms: 5,
                                replies: vec![WsFrameSpec {
                                    frame_type: WsFrameType::Text,
                                    payload: "{\"pong\":true}".to_string(),
                                }],
                            }],
                            interval_push: Some(WsIntervalPushSpec {
                                enabled: true,
                                interval_ms: 1000,
                                payload: "{\"tick\":1}".to_string(),
                            }),
                        }),
                    }],
                },
                ApiSpec {
                    protocol: ProtocolKind::Grpc,
                    directory_path: "rpc".to_string(),
                    method: "POST".to_string(),
                    path: "/greeter.Greeter/SayHello".to_string(),
                    match_type: MatchType::Exact,
                    priority: 0,
                    name: "Greeter SayHello".to_string(),
                    description: "gRPC unary RPC".to_string(),
                    sort_order: 5,
                    pre_steps: Vec::new(),
                    post_steps: Vec::new(),
                    grpc: Some(GrpcMethodSpec {
                        proto_asset_key: "greeter-proto".to_string(),
                        service: "greeter.Greeter".to_string(),
                        method_name: "SayHello".to_string(),
                        call_type: GrpcCallType::Unary,
                        use_reflection: false,
                    }),
                    assertions: Vec::new(),
                    examples: vec![ExampleStub {
                        name: "hello-reply".to_string(),
                        match_headers: BTreeMap::new(),
                        match_query: BTreeMap::new(),
                        match_body: BTreeMap::new(),
                        match_mode: MatchMode::All,
                        match_path_params: BTreeMap::new(),
                        pre_steps: Vec::new(),
                        status_code: 200,
                        response_headers: BTreeMap::new(),
                        response_body: "{\"message\":\"Hello {{ req.body.name }}\"}".to_string(),
                        response_format: "json".to_string(),
                        response_delay: 0,
                        delay_strategy: "fixed".to_string(),
                        delay_min: 0,
                        delay_max: 0,
                        asset_delivery: "inline".to_string(),
                        is_recorded: false,
                        sort_order: 1,
                        is_default: true,
                        sse_events: None,
                        ws_rules: None,
                    }],
                },
            ],
            bank: BankSpec {
                datasources: vec![
                    DataSourceSpec {
                        key: "local-sqlite".to_string(),
                        name: "Local SQLite".to_string(),
                        scope: EnvironmentScope::Local,
                        managed_by_server: false,
                        db_type: DataSourceType::Sqlite,
                        host: String::new(),
                        port: None,
                        database_name: "orders.db".to_string(),
                        username: String::new(),
                        secret_ref: Some("keychain://simmock/local/sqlite".to_string()),
                        is_enabled: true,
                    },
                    DataSourceSpec {
                        key: "staging-pg".to_string(),
                        name: "Staging PG".to_string(),
                        scope: EnvironmentScope::Server,
                        managed_by_server: true,
                        db_type: DataSourceType::Postgres,
                        host: "<server-managed>".to_string(),
                        port: Some(5432),
                        database_name: "orders".to_string(),
                        username: "readonly".to_string(),
                        secret_ref: Some("server-preset://staging-pg".to_string()),
                        is_enabled: true,
                    },
                ],
                variables: vec![
                    BankVariableSpec {
                        key: "default_currency".to_string(),
                        name: "currency".to_string(),
                        scope: BankVariableScope::Global,
                        api_key: None,
                        value: Some("CNY".to_string()),
                        is_secret: false,
                        source: "manual".to_string(),
                    },
                    BankVariableSpec {
                        key: "signing_secret".to_string(),
                        name: "signing_secret".to_string(),
                        scope: BankVariableScope::Global,
                        api_key: None,
                        value: None,
                        is_secret: true,
                        source: "manual".to_string(),
                    },
                ],
                operations: vec![BankOperationSpec {
                    key: "seed-order".to_string(),
                    name: "Seed Order Row".to_string(),
                    op_type: BankOperationType::DbQuery,
                    datasource_key: "local-sqlite".to_string(),
                    sql_text: Some("SELECT id FROM orders LIMIT 1".to_string()),
                    redis_command: None,
                    redis_args: None,
                    timeout_ms: 3000,
                    max_rows: Some(10),
                    is_write: false,
                    capture_rules: vec![CaptureRuleSpec {
                        var: "existing_order_id".to_string(),
                        path: "$[0].id".to_string(),
                    }],
                }],
            },
            scenarios: vec![ScenarioSpec {
                id: "checkout-flow".to_string(),
                name: "Checkout E2E".to_string(),
                description: "Three-phase scenario".to_string(),
                variables: scenario_vars,
                setup_steps: vec![ScenarioStepSpec {
                    id: "setup-seed".to_string(),
                    kind: ScenarioStepKind::BankOp,
                    api_key: None,
                    operation_key: Some("seed-order".to_string()),
                    override_body: None,
                    var_name: None,
                    value: None,
                    delay_ms: None,
                    extract: Vec::new(),
                    assertions: Vec::new(),
                }],
                main_steps: vec![ScenarioStepSpec {
                    id: "main-create".to_string(),
                    kind: ScenarioStepKind::ApiCall,
                    api_key: Some("http:POST:/orders/{id}".to_string()),
                    operation_key: None,
                    override_body: Some("{\"sku\":\"SKU-1\"}".to_string()),
                    var_name: None,
                    value: None,
                    delay_ms: None,
                    extract: vec![ExtractRuleSpec {
                        var: "created_id".to_string(),
                        source: "jsonpath".to_string(),
                        expr: "$.order_id".to_string(),
                    }],
                    assertions: vec![AssertionSpec {
                        target: "status".to_string(),
                        operator: MatchOperator::EqualTo,
                        expected: Some(json!(201)),
                    }],
                }],
                teardown_steps: vec![ScenarioStepSpec {
                    id: "teardown-wait".to_string(),
                    kind: ScenarioStepKind::Delay,
                    api_key: None,
                    operation_key: None,
                    override_body: None,
                    var_name: None,
                    value: None,
                    delay_ms: Some(10),
                    extract: Vec::new(),
                    assertions: Vec::new(),
                }],
            }],
            load_plans: vec![LoadPlanSpec {
                id: "checkout-load".to_string(),
                name: "Checkout Load".to_string(),
                scenario_id: "checkout-flow".to_string(),
                target_env_slug: "local-mock".to_string(),
                profile: LoadProfileSpec {
                    mode: LoadProfileMode::Ramping,
                    max_vus: 50,
                    target_rps: Some(200),
                    duration_sec: Some(30),
                    stages: vec![LoadStageSpec {
                        duration_sec: 30,
                        target_rps: Some(200),
                        target_vus: Some(50),
                    }],
                },
                datasets: vec![DatasetBindingSpec {
                    name: "csv".to_string(),
                    asset_key: "skus-csv".to_string(),
                    sharing_mode: DatasetSharingMode::Sequential,
                    has_header: true,
                }],
                sla_rules: vec![SlaRuleSpec {
                    metric: "p99_ms".to_string(),
                    operator: SlaOperator::Lt,
                    threshold: 120.0,
                    abort_on_breach: false,
                }],
                push_report_to_server: false,
            }],
            assets_manifest: vec![
                AssetManifestEntry {
                    asset_key: "greeter-proto".to_string(),
                    kind: AssetKind::Proto,
                    relative_path: "protos/greeter.proto".to_string(),
                    sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                        .to_string(),
                    size_bytes: 128,
                    mime_type: "text/plain".to_string(),
                },
                AssetManifestEntry {
                    asset_key: "skus-csv".to_string(),
                    kind: AssetKind::DatasetCsv,
                    relative_path: "datasets/skus.csv".to_string(),
                    sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                        .to_string(),
                    size_bytes: 64,
                    mime_type: "text/csv".to_string(),
                },
            ],
        }
    }

    #[test]
    fn full_five_protocol_split_workspace_roundtrip_is_lossless() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let project = sample_five_protocol_project();

        let tracker = SelfWriteTracker::default();
        save_workspace(root, &project, Some(&tracker)).expect("save split workspace");

        // Write actual `.proto` and user files in protos/datasets/root to verify preservation & loading.
        let proto_text = "syntax = \"proto3\";\npackage greeter;\nservice Greeter {}\n";
        fs::write(root.join("protos/greeter.proto"), proto_text).expect("write proto");
        fs::write(root.join("datasets/skus.csv"), "sku\nSKU-1\n").expect("write csv");
        fs::write(root.join("README.md"), "# User Docs\n").expect("write user readme");

        // Verify Chapter 4.3 physical layout & template separation.
        assert!(root.join("simmock.project.json").is_file());
        assert!(root.join(".gitignore").is_file());
        assert!(root.join("environments/local-mock.env.json").is_file());
        assert!(root.join("environments/staging-server.env.json").is_file());
        assert!(root.join("bank/datasources.json").is_file());
        assert!(root.join("bank/variables.json").is_file());
        assert!(root.join("bank/operations.json").is_file());
        assert!(root.join("scenarios/checkout-flow.scenario.json").is_file());
        assert!(root.join("load_plans/checkout-load.load.json").is_file());
        assert!(root.join("assets/assets.json").is_file());

        let stubs_dir = root.join("apis/orders/checkout/post-orders-id.stubs");
        assert!(stubs_dir.join("00-vip-order.meta.json").is_file());
        assert!(stubs_dir.join("00-vip-order.template.json").is_file());
        assert!(stubs_dir.join("01-default-order.meta.json").is_file());
        assert!(stubs_dir.join("01-default-order.template.json").is_file());

        // Verify `.meta.json` clears `response_body` and points to `template_file`.
        let meta_raw =
            fs::read_to_string(stubs_dir.join("00-vip-order.meta.json")).expect("read meta");
        let meta_json: Value = serde_json::from_str(&meta_raw).expect("parse meta");
        assert_eq!(meta_json["response_body"], json!(""));
        assert_eq!(meta_json["template_file"], json!("00-vip-order.template.json"));

        // Verify self-write tracker recorded written paths.
        assert!(tracker.is_suppressed(&root.join("simmock.project.json")));

        // Roundtrip load and verify exact equality across all 5 protocols, environments, bank,
        // scenario, load_plan, manifest, and proto sources!
        let loaded = load_workspace(root).expect("load split workspace");
        assert_eq!(loaded.layout, WorkspaceLayoutKind::SplitDirectory);
        assert!(
            loaded.parse_errors.is_empty(),
            "unexpected parse errors: {:?}",
            loaded.parse_errors
        );
        assert_eq!(loaded.project, project);
        assert_eq!(
            loaded.proto_sources.get("protos/greeter.proto").map(String::as_str),
            Some(proto_text)
        );
        assert!(root.join("README.md").is_file());
    }

    #[test]
    fn loads_monolithic_single_file_project_compatibly() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let mut project = sample_five_protocol_project();
        project.assets_manifest.clear();

        let raw = to_pretty_json_deterministic(&project).expect("serialize monolithic");
        fs::write(root.join("simmock.project.json"), raw).expect("write monolithic file");

        let loaded = load_workspace(root).expect("load monolithic workspace");
        assert_eq!(loaded.layout, WorkspaceLayoutKind::MonolithicFile);
        assert!(loaded.parse_errors.is_empty());
        assert_eq!(loaded.project, project);
    }

    #[test]
    fn gitignore_auto_guard_preserves_user_rules_and_is_idempotent() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        fs::write(root.join(".gitignore"), "# custom\n/target/\n*.local.json\n")
            .expect("write initial gitignore");

        ensure_workspace_gitignore(root, None).expect("first ensure");
        let after_first = fs::read_to_string(root.join(".gitignore")).expect("read first");
        assert!(after_first.contains("# custom\n/target/\n*.local.json\n"));
        assert!(after_first.contains(".simmock-cache/\n"));
        assert!(after_first.contains("*.secret\n"));
        assert_eq!(after_first.matches("*.local.json").count(), 1);

        ensure_workspace_gitignore(root, None).expect("second ensure");
        let after_second = fs::read_to_string(root.join(".gitignore")).expect("read second");
        assert_eq!(after_first, after_second);
    }

    #[test]
    fn resaving_after_deletions_cleans_stale_managed_files_without_touching_user_files() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let mut project = sample_five_protocol_project();
        save_workspace(root, &project, None).expect("initial save");

        // Plant user files in root, protos, datasets, assets.
        fs::write(root.join("README.md"), "keep me").expect("write readme");
        fs::write(root.join("protos/greeter.proto"), "syntax = \"proto3\";\n").expect("write proto");
        fs::write(root.join("datasets/skus.csv"), "sku\nA\n").expect("write csv");
        fs::write(root.join("assets/logo.txt"), "logo").expect("write asset");

        // Remove 1 environment, all realtime APIs, 1 stub from HTTP API, scenario, and load plan.
        project.environments.retain(|e| e.slug == "local-mock");
        project.apis.retain(|a| a.directory_path != "realtime");
        project.apis[0].examples.truncate(1);
        project.scenarios.clear();
        project.load_plans.clear();

        save_workspace(root, &project, None).expect("resave after deletions");

        assert!(!root.join("environments/staging-server.env.json").exists());
        assert!(!root.join("apis/realtime").exists());
        assert!(
            !root
                .join("apis/orders/checkout/post-orders-id.stubs/01-default-order.meta.json")
                .exists()
        );
        assert!(
            !root
                .join("apis/orders/checkout/post-orders-id.stubs/01-default-order.template.json")
                .exists()
        );
        assert!(!root.join("scenarios/checkout-flow.scenario.json").exists());
        assert!(!root.join("load_plans/checkout-load.load.json").exists());

        // User files remain untouched.
        assert_eq!(
            fs::read_to_string(root.join("README.md")).expect("readme"),
            "keep me"
        );
        assert!(root.join("protos/greeter.proto").is_file());
        assert!(root.join("datasets/skus.csv").is_file());
        assert!(root.join("assets/logo.txt").is_file());

        let loaded = load_workspace(root).expect("reload");
        assert!(loaded.parse_errors.is_empty());
        assert_eq!(loaded.project, project);
    }

    #[test]
    fn secret_hard_gate_blocks_plaintext_secrets_and_smp_tokens_leaving_disk_untouched() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root_a = temp.path().join("ws-secret-env");
        let mut proj_secret = create_default_project("sec", "Secret Test", 8787);
        proj_secret.environments[0].variables.push(EnvVariableSpec {
            key: "DB_PASS".to_string(),
            default_value: Some("SuperPlaintext123".to_string()),
            is_secret: true,
            description: "Leaked secret".to_string(),
        });

        let err = save_workspace(&root_a, &proj_secret, None)
            .expect_err("must reject plaintext secret env var");
        assert_eq!(err.code, "protocol.secret_plaintext_forbidden");
        assert!(!root_a.exists(), "rejected save must not touch disk");

        let root_b = temp.path().join("ws-smp-token");
        let mut proj_token = create_default_project("tok", "Token Test", 8787);
        proj_token.project.global_headers.insert(
            "Authorization".to_string(),
            "Bearer smp_live_abc123456789".to_string(),
        );
        let err_tok = save_workspace(&root_b, &proj_token, None)
            .expect_err("must reject raw smp_ token");
        assert_eq!(err_tok.code, "protocol.secret_plaintext_forbidden");
        assert!(!err_tok.message_zh.contains("smp_live_abc123456789"));
        assert!(!err_tok.message_en.contains("smp_live_abc123456789"));
        assert!(!root_b.exists(), "rejected token save must not touch disk");
    }

    #[test]
    fn rejects_path_traversal_and_escaping_symlinks() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let ws = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&ws).expect("create ws");
        fs::create_dir_all(&outside).expect("create outside");
        fs::write(outside.join("secret.proto"), "syntax = \"proto3\";\n").expect("write outside");

        for bad in [
            "",
            "   ",
            "../escape.json",
            "apis/../../escape.json",
            "/etc/passwd",
            "apis\\windows.json",
            "C:drive.json",
            "bad\0null.json",
        ] {
            let err = validate_relative_path(bad).expect_err("must reject invalid relative path");
            assert_eq!(err.code, "desktop.invalid_workspace_path", "path={bad:?}");
        }

        // Save rejects traversal in API directory_path before writing.
        let mut bad_proj = create_default_project("bad", "Bad", 8787);
        bad_proj.apis.push(ApiSpec {
            protocol: ProtocolKind::Http,
            directory_path: "../escape".to_string(),
            method: "GET".to_string(),
            path: "/ok".to_string(),
            match_type: MatchType::Exact,
            priority: 0,
            name: "Bad".to_string(),
            description: String::new(),
            sort_order: 0,
            pre_steps: Vec::new(),
            post_steps: Vec::new(),
            grpc: None,
            assertions: Vec::new(),
            examples: Vec::new(),
        });
        let err = save_workspace(&ws, &bad_proj, None).expect_err("reject traversal api dir");
        assert_eq!(err.code, "desktop.invalid_workspace_path");
        assert!(!ws.join("simmock.project.json").exists());

        #[cfg(unix)]
        {
            let mut proj = create_default_project("sym", "Symlink Test", 8787);
            proj.assets_manifest.push(AssetManifestEntry {
                asset_key: "escape-proto".to_string(),
                kind: AssetKind::Proto,
                relative_path: "protos/escape.proto".to_string(),
                sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                    .to_string(),
                size_bytes: 10,
                mime_type: "text/plain".to_string(),
            });
            save_workspace(&ws, &proj, None).expect("save clean workspace");

            std::os::unix::fs::symlink(
                outside.join("secret.proto"),
                ws.join("protos/escape.proto"),
            )
            .expect("create escaping symlink");

            let resolve_err = resolve_safe_workspace_path(&ws, "protos/escape.proto")
                .expect_err("must reject escaping symlink");
            assert_eq!(resolve_err.code, "desktop.invalid_workspace_path");

            let load_err = load_workspace(&ws).expect_err("load must reject escaping proto symlink");
            assert_eq!(load_err.code, "desktop.invalid_workspace_path");
        }
    }

    #[test]
    fn isolates_corrupt_single_files_while_loading_healthy_apis_and_environments() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let mut project = sample_five_protocol_project();
        project.assets_manifest.clear();
        save_workspace(root, &project, None).expect("save healthy workspace");

        // Plant corrupt API and corrupt environment alongside healthy ones.
        fs::write(
            root.join("apis/orders/checkout/broken.api.json"),
            "{ not valid json",
        )
        .expect("write broken api");
        fs::write(root.join("environments/broken.env.json"), "[[[corrupt")
            .expect("write broken env");

        let loaded = load_workspace(root).expect("load with fault isolation");
        assert_eq!(loaded.layout, WorkspaceLayoutKind::SplitDirectory);
        assert_eq!(loaded.project.apis.len(), project.apis.len());
        assert_eq!(loaded.project.environments.len(), project.environments.len());
        assert_eq!(loaded.parse_errors.len(), 2);

        let err_paths: Vec<&str> = loaded
            .parse_errors
            .iter()
            .map(|e| e.relative_path.as_str())
            .collect();
        assert!(err_paths.contains(&"apis/orders/checkout/broken.api.json"));
        assert!(err_paths.contains(&"environments/broken.env.json"));
        for parse_err in &loaded.parse_errors {
            assert_eq!(parse_err.error.code, "desktop.invalid_json");
        }
    }

    #[tokio::test]
    async fn save_workspace_with_watcher_tracker_suppresses_all_self_write_events() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let mut project = sample_five_protocol_project();
        project.assets_manifest.clear();

        let watcher = crate::watcher::WorkspaceWatcher::with_config(
            std::time::Duration::from_millis(80),
            std::time::Duration::from_millis(900),
        );
        let mut rx = watcher.subscribe();
        watcher
            .watch_workspace("ws-save-suppress", root)
            .expect("watch root");

        tokio::time::sleep(std::time::Duration::from_millis(150)).await;

        let tracker = watcher.tracker();
        save_workspace(root, &project, Some(&tracker)).expect("save tracked workspace");

        let recv = tokio::time::timeout(std::time::Duration::from_millis(450), rx.recv()).await;
        assert!(
            recv.is_err(),
            "save_workspace with SelfWriteTracker must produce zero watcher events, got: {recv:?}"
        );
        watcher.stop_all();
    }

    #[test]
    fn disambiguates_slug_collisions_and_isolates_secret_leaks_on_split_load() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let root = temp.path();
        let mut project = create_default_project("collide", "Collide", 8787);
        project.environments = vec![
            EnvironmentSpec {
                slug: "dev".to_string(),
                name: "Dev A".to_string(),
                scope: EnvironmentScope::Local,
                is_default: true,
                variables: Vec::new(),
            },
            EnvironmentSpec {
                slug: "DEV".to_string(),
                name: "Dev B".to_string(),
                scope: EnvironmentScope::Local,
                is_default: false,
                variables: Vec::new(),
            },
            EnvironmentSpec {
                slug: "dev-2".to_string(),
                name: "Dev C".to_string(),
                scope: EnvironmentScope::Server,
                is_default: false,
                variables: Vec::new(),
            },
        ];

        save_workspace(root, &project, None).expect("save colliding slugs");
        assert!(root.join("environments/dev.env.json").is_file());
        assert!(root.join("environments/dev-2.env.json").is_file());
        assert!(root.join("environments/dev-2-2.env.json").is_file());

        // Plant a manually edited environment file that leaks a plaintext secret.
        fs::write(
            root.join("environments/leaked.env.json"),
            r#"{"slug":"leaked","name":"Leaked","scope":"local","variables":[{"key":"K","default_value":"plain","is_secret":true}]}"#,
        )
        .expect("write leaked env");

        let loaded = load_workspace(root).expect("load isolating secret leak");
        assert_eq!(loaded.project.environments.len(), 3);
        assert_eq!(loaded.parse_errors.len(), 1);
        assert_eq!(
            loaded.parse_errors[0].relative_path,
            "environments/leaked.env.json"
        );
        assert_eq!(
            loaded.parse_errors[0].error.code,
            "protocol.secret_plaintext_forbidden"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_directory_symlink_loops_and_parent_escapes_in_apis() {
        let temp = tempfile::tempdir().expect("create tempdir");
        let ws_self = temp.path().join("ws-self-loop");
        let project = create_default_project("loop", "Loop", 8787);
        save_workspace(&ws_self, &project, None).expect("save clean ws");

        std::os::unix::fs::symlink(".", ws_self.join("apis/self")).expect("create self loop");
        let err_self = load_workspace(&ws_self).expect_err("must reject apis/self -> . loop");
        assert_eq!(err_self.code, "desktop.invalid_workspace_path");

        let ws_up = temp.path().join("ws-up-loop");
        save_workspace(&ws_up, &project, None).expect("save clean ws");
        std::os::unix::fs::symlink("..", ws_up.join("apis/up")).expect("create parent link");
        let err_up = load_workspace(&ws_up).expect_err("must reject apis/up -> .. link");
        assert_eq!(err_up.code, "desktop.invalid_workspace_path");
    }

    #[test]
    fn validates_all_assets_manifest_entries_on_split_and_monolithic_loads() {
        let temp = tempfile::tempdir().expect("create tempdir");

        // 1. Split layout: malicious DatasetCsv traversal in assets/assets.json.
        let ws_split = temp.path().join("ws-split-csv");
        let project = create_default_project("csv", "CSV", 8787);
        save_workspace(&ws_split, &project, None).expect("save split ws");
        let malicious_manifest = vec![AssetManifestEntry {
            asset_key: "bad-csv".to_string(),
            kind: AssetKind::DatasetCsv,
            relative_path: "../../etc/passwd".to_string(),
            sha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd".to_string(),
            size_bytes: 16,
            mime_type: "text/csv".to_string(),
        }];
        fs::write(
            ws_split.join("assets/assets.json"),
            to_pretty_json_deterministic(&malicious_manifest).expect("json"),
        )
        .expect("write malicious assets.json");
        let err_split =
            load_workspace(&ws_split).expect_err("split load must reject traversal DatasetCsv");
        assert_eq!(err_split.code, "desktop.invalid_workspace_path");

        // 2. Monolithic layout: malicious DatasetCsv traversal in simmock.project.json.
        let ws_mono = temp.path().join("ws-mono-csv");
        fs::create_dir_all(&ws_mono).expect("create mono dir");
        let mut mono_proj = create_default_project("csv-mono", "CSV Mono", 8787);
        mono_proj.assets_manifest = malicious_manifest;
        fs::write(
            ws_mono.join("simmock.project.json"),
            to_pretty_json_deterministic(&mono_proj).expect("json"),
        )
        .expect("write mono project");
        let err_mono =
            load_workspace(&ws_mono).expect_err("monolithic load must reject traversal DatasetCsv");
        assert_eq!(err_mono.code, "desktop.invalid_workspace_path");

        // 3. Escaping symlink on DatasetCsv in both layouts.
        #[cfg(unix)]
        {
            let outside = temp.path().join("outside-csv");
            fs::create_dir_all(&outside).expect("create outside");
            fs::write(outside.join("secret.csv"), "a,b\n1,2\n").expect("write outside csv");

            let ws_sym = temp.path().join("ws-split-sym-csv");
            save_workspace(&ws_sym, &project, None).expect("save split ws");
            let sym_manifest = vec![AssetManifestEntry {
                asset_key: "sym-csv".to_string(),
                kind: AssetKind::DatasetCsv,
                relative_path: "datasets/escape.csv".to_string(),
                sha256: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
                    .to_string(),
                size_bytes: 8,
                mime_type: "text/csv".to_string(),
            }];
            fs::write(
                ws_sym.join("assets/assets.json"),
                to_pretty_json_deterministic(&sym_manifest).expect("json"),
            )
            .expect("write sym manifest");
            std::os::unix::fs::symlink(
                outside.join("secret.csv"),
                ws_sym.join("datasets/escape.csv"),
            )
            .expect("create escaping csv symlink");
            let err_sym = load_workspace(&ws_sym)
                .expect_err("split load must reject escaping DatasetCsv symlink");
            assert_eq!(err_sym.code, "desktop.invalid_workspace_path");

            let ws_mono_sym = temp.path().join("ws-mono-sym-csv");
            fs::create_dir_all(ws_mono_sym.join("datasets")).expect("create datasets dir");
            let mut mono_sym_proj = create_default_project("sym-mono", "Sym Mono", 8787);
            mono_sym_proj.assets_manifest = sym_manifest;
            fs::write(
                ws_mono_sym.join("simmock.project.json"),
                to_pretty_json_deterministic(&mono_sym_proj).expect("json"),
            )
            .expect("write mono sym project");
            std::os::unix::fs::symlink(
                outside.join("secret.csv"),
                ws_mono_sym.join("datasets/escape.csv"),
            )
            .expect("create escaping mono csv symlink");
            let err_mono_sym = load_workspace(&ws_mono_sym)
                .expect_err("monolithic load must reject escaping DatasetCsv symlink");
            assert_eq!(err_mono_sym.code, "desktop.invalid_workspace_path");
        }
    }

    #[test]
    fn validates_directories_and_api_directory_path_on_split_and_monolithic_loads() {
        let temp = tempfile::tempdir().expect("create tempdir");

        // 1. Split layout: malicious `directories` in simmock.project.json.
        let ws_split_dirs = temp.path().join("ws-split-bad-dirs");
        let base_proj = create_default_project("dirs", "Dirs", 8787);
        save_workspace(&ws_split_dirs, &base_proj, None).expect("save clean ws");
        let mut manifest_val: Value = serde_json::from_str(
            &fs::read_to_string(ws_split_dirs.join("simmock.project.json")).expect("read"),
        )
        .expect("parse");
        manifest_val["directories"] = json!(["../../escape"]);
        fs::write(
            ws_split_dirs.join("simmock.project.json"),
            to_pretty_json_deterministic(&manifest_val).expect("json"),
        )
        .expect("write bad manifest");
        let err = load_workspace(&ws_split_dirs)
            .expect_err("split load must reject traversal in directories");
        assert_eq!(err.code, "desktop.invalid_workspace_path");

        // 2. Split layout: malicious `directory_path` in an `.api.json`.
        let ws_split_api = temp.path().join("ws-split-bad-api-dir");
        save_workspace(&ws_split_api, &base_proj, None).expect("save clean ws");
        let bad_api = json!({
            "protocol": "http",
            "directory_path": "../../escape",
            "method": "GET",
            "path": "/ok",
            "match_type": "exact",
            "name": "Bad Dir"
        });
        fs::write(
            ws_split_api.join("apis/bad.api.json"),
            to_pretty_json_deterministic(&bad_api).expect("json"),
        )
        .expect("write bad api");
        let err = load_workspace(&ws_split_api)
            .expect_err("split load must reject traversal in api.directory_path");
        assert_eq!(err.code, "desktop.invalid_workspace_path");

        // 3. Monolithic layout: malicious `directories`.
        let ws_mono_dirs = temp.path().join("ws-mono-bad-dirs");
        fs::create_dir_all(&ws_mono_dirs).expect("mkdir");
        let mut mono_dirs = create_default_project("mdirs", "Mono Dirs", 8787);
        mono_dirs.directories = vec!["../../escape".to_string()];
        fs::write(
            ws_mono_dirs.join("simmock.project.json"),
            to_pretty_json_deterministic(&mono_dirs).expect("json"),
        )
        .expect("write mono");
        let err = load_workspace(&ws_mono_dirs)
            .expect_err("monolithic load must reject traversal in directories");
        assert_eq!(err.code, "desktop.invalid_workspace_path");

        // 4. Monolithic layout: malicious `api.directory_path`.
        let ws_mono_api = temp.path().join("ws-mono-bad-api-dir");
        fs::create_dir_all(&ws_mono_api).expect("mkdir");
        let mut mono_api = create_default_project("mapi", "Mono API", 8787);
        mono_api.apis.push(ApiSpec {
            protocol: ProtocolKind::Http,
            directory_path: "../../escape".to_string(),
            method: "GET".to_string(),
            path: "/ok".to_string(),
            match_type: MatchType::Exact,
            priority: 0,
            name: "Bad".to_string(),
            description: String::new(),
            sort_order: 0,
            pre_steps: Vec::new(),
            post_steps: Vec::new(),
            grpc: None,
            assertions: Vec::new(),
            examples: Vec::new(),
        });
        fs::write(
            ws_mono_api.join("simmock.project.json"),
            to_pretty_json_deterministic(&mono_api).expect("json"),
        )
        .expect("write mono api");
        let err = load_workspace(&ws_mono_api)
            .expect_err("monolithic load must reject traversal in api.directory_path");
        assert_eq!(err.code, "desktop.invalid_workspace_path");
    }
}
