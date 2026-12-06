//! Dual-layer credential vault backed by OS keychain with AES-256-GCM encrypted file fallback.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use simmock_runner::SecretProvider;
use simmock_template::BilingualError;
use uuid::Uuid;

use crate::error::DesktopHostError;

const SERVICE_PREFIX: &str = "dev.simmock.desktop";
const VAULT_CIPHER: &str = "aes-256-gcm";
const VAULT_FILE_NAME: &str = "vault.enc";
const VAULT_KEY_NAME: &str = "vault.key";
const VAULT_INDEX_NAME: &str = "vault-index.json";
const MASTER_KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

/// Controls whether [`KeyringVault`] attempts OS keychain first or isolates to encrypted files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyringBackendMode {
    /// Production default: try OS native keychain, automatically falling back to AES-256-GCM file.
    OsWithEncryptedFallback,
    /// Isolated mode (used in tests and headless sandboxes): only read/write AES-256-GCM file.
    EncryptedFileOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedVaultEnvelope {
    cipher: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct VaultKeyIndex {
    scopes: BTreeMap<String, BTreeSet<String>>,
}

type SecretStoreMap = BTreeMap<String, BTreeMap<String, String>>;

struct VaultState {
    fallback_active: bool,
    index: VaultKeyIndex,
}

/// Dual-layer desktop secret vault implementing [`simmock_runner::SecretProvider`].
#[derive(Clone)]
pub struct KeyringVault {
    data_dir: PathBuf,
    mode: KeyringBackendMode,
    inner: Arc<Mutex<VaultState>>,
}

impl KeyringVault {
    /// Creates a [`KeyringVault`] rooted at `data_dir` with the specified backend mode.
    #[must_use]
    pub fn new(data_dir: PathBuf, mode: KeyringBackendMode) -> Self {
        let index = load_key_index(&data_dir.join(VAULT_INDEX_NAME)).unwrap_or_default();
        let fallback_active = mode == KeyringBackendMode::EncryptedFileOnly
            || data_dir.join(VAULT_FILE_NAME).exists();
        Self {
            data_dir,
            mode,
            inner: Arc::new(Mutex::new(VaultState {
                fallback_active,
                index,
            })),
        }
    }

    /// Creates a production [`KeyringVault`] with OS keychain primary and encrypted file fallback.
    #[must_use]
    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        Self::new(data_dir, KeyringBackendMode::OsWithEncryptedFallback)
    }

    /// Creates an isolated [`KeyringVault`] using only the AES-256-GCM encrypted file backend.
    #[must_use]
    pub fn encrypted_only(data_dir: PathBuf) -> Self {
        Self::new(data_dir, KeyringBackendMode::EncryptedFileOnly)
    }

    /// Returns whether the encrypted file fallback is currently active.
    #[must_use]
    pub fn is_fallback_active(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.fallback_active)
            .unwrap_or(true)
    }

    /// Stores a secret under `(scope, key)`.
    ///
    /// Returns `Ok(true)` if persisted in OS keychain, or `Ok(false)` if stored in the AES-256-GCM
    /// encrypted fallback file.
    pub fn set_secret(
        &self,
        scope: &str,
        key: &str,
        value: &str,
    ) -> Result<bool, DesktopHostError> {
        validate_scope_and_key(scope, key)?;

        let mut guard = self.lock_state()?;
        let mut stored_in_os = false;

        if self.mode == KeyringBackendMode::OsWithEncryptedFallback {
            let service = format!("{SERVICE_PREFIX}:{scope}");
            if let Ok(entry) = keyring::Entry::new(&service, key) {
                if entry.set_password(value).is_ok() {
                    stored_in_os = true;
                }
            }
        }

        if stored_in_os {
            // Remove any stale fallback copy for this entry if vault.enc exists.
            if self.vault_file_path().exists() {
                let mut store = self.load_encrypted_store()?;
                if remove_from_store(&mut store, scope, key) {
                    if store.is_empty() {
                        remove_file_if_exists(&self.vault_file_path())?;
                        guard.fallback_active = false;
                    } else {
                        self.save_encrypted_store(&store)?;
                    }
                }
            } else {
                guard.fallback_active = false;
            }
        } else {
            guard.fallback_active = true;
            let mut store = self.load_encrypted_store()?;
            store
                .entry(scope.to_string())
                .or_default()
                .insert(key.to_string(), value.to_string());
            self.save_encrypted_store(&store)?;
        }

        let mut next_index = guard.index.clone();
        next_index
            .scopes
            .entry(scope.to_string())
            .or_default()
            .insert(key.to_string());
        self.save_key_index(&next_index)?;
        guard.index = next_index;

        Ok(stored_in_os)
    }

    /// Deletes a secret from OS keychain (when enabled), encrypted fallback store, and key index.
    pub fn delete_secret(&self, scope: &str, key: &str) -> Result<(), DesktopHostError> {
        validate_scope_and_key(scope, key)?;

        let mut guard = self.lock_state()?;

        if self.mode == KeyringBackendMode::OsWithEncryptedFallback {
            let service = format!("{SERVICE_PREFIX}:{scope}");
            if let Ok(entry) = keyring::Entry::new(&service, key) {
                let _ = entry.delete_credential();
            }
        }

        if self.vault_file_path().exists() {
            let mut store = self.load_encrypted_store()?;
            if remove_from_store(&mut store, scope, key) {
                if store.is_empty() {
                    remove_file_if_exists(&self.vault_file_path())?;
                    if self.mode == KeyringBackendMode::OsWithEncryptedFallback {
                        guard.fallback_active = false;
                    }
                } else {
                    self.save_encrypted_store(&store)?;
                }
            }
        }

        let mut next_index = guard.index.clone();
        if let Some(keys) = next_index.scopes.get_mut(scope) {
            keys.remove(key);
            if keys.is_empty() {
                next_index.scopes.remove(scope);
            }
        }
        self.save_key_index(&next_index)?;
        guard.index = next_index;

        Ok(())
    }

    /// Lists known secret key names in `scope` (never returns secret values).
    #[must_use]
    pub fn list_secret_keys(&self, scope: &str) -> Vec<String> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| {
                g.index
                    .scopes
                    .get(scope)
                    .map(|set| set.iter().cloned().collect())
            })
            .unwrap_or_default()
    }

    /// Returns whether a secret key is registered under `scope` (never returns secret values).
    #[must_use]
    pub fn has_secret(&self, scope: &str, key: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.index.scopes.get(scope).map(|set| set.contains(key)))
            .unwrap_or(false)
    }

    /// Retrieves a raw secret value for internal runtime use only (never exposed via IPC).
    pub(crate) fn get_secret_raw(
        &self,
        scope: &str,
        key: &str,
    ) -> Result<Option<String>, DesktopHostError> {
        validate_scope_and_key(scope, key)?;

        let mut guard = self.lock_state()?;

        if self.mode == KeyringBackendMode::OsWithEncryptedFallback {
            let service = format!("{SERVICE_PREFIX}:{scope}");
            match keyring::Entry::new(&service, key).and_then(|entry| entry.get_password()) {
                Ok(secret) => return Ok(Some(secret)),
                Err(keyring::Error::NoEntry) => {
                    // Fall through to encrypted store in case this key was saved during fallback.
                }
                Err(_) => {
                    guard.fallback_active = true;
                }
            }
        }

        if !self.vault_file_path().exists() {
            return Ok(None);
        }

        let store = self.load_encrypted_store()?;
        Ok(store.get(scope).and_then(|bucket| bucket.get(key)).cloned())
    }

    /// Resolves a structured `secret_ref` across supported reference schemes:
    /// - `keychain://simmock/<scope>/<key>` (with exact `"refs"` fallback)
    /// - `env://<project>/<env>/<key>` (mapping to `env:<project>:<env>`, fallback `simmock:<project>:<env>`)
    /// - `<scope>/<key>` or `<scope>:<key>` (splitting on the last `/` or `:`)
    pub fn resolve_secret_ref(&self, secret_ref: &str) -> Result<Option<String>, DesktopHostError> {
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
            return Err(DesktopHostError::invalid_input(
                "凭据引用不能为空且不能包含控制字符",
                "Secret reference must be non-empty and contain no control characters",
            ));
        }

        let candidates = parse_secret_ref_candidates(trimmed)?;
        for (scope, key) in candidates {
            if let Some(val) = self.get_secret_raw(&scope, &key)? {
                return Ok(Some(val));
            }
        }

        Ok(None)
    }

    /// Exports all secrets within a single `scope` for controlled worker child-process injection.
    #[allow(dead_code)]
    pub(crate) fn export_scope_for_worker(
        &self,
        scope: &str,
    ) -> Result<BTreeMap<String, String>, DesktopHostError> {
        validate_component("scope", scope)?;
        let keys = self.list_secret_keys(scope);
        let mut resolved = BTreeMap::new();
        for key in keys {
            if let Some(value) = self.get_secret_raw(scope, &key)? {
                resolved.insert(key, value);
            }
        }
        Ok(resolved)
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, VaultState>, DesktopHostError> {
        self.inner.lock().map_err(|_| {
            DesktopHostError::internal(
                "凭据库内部锁已损坏",
                "Credential vault internal lock was poisoned",
            )
        })
    }

    fn vault_file_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_FILE_NAME)
    }

    fn vault_key_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_KEY_NAME)
    }

    fn vault_index_path(&self) -> PathBuf {
        self.data_dir.join(VAULT_INDEX_NAME)
    }

    fn ensure_data_dir(&self) -> Result<(), DesktopHostError> {
        let existed = self.data_dir.exists();
        fs::create_dir_all(&self.data_dir).map_err(|err| {
            DesktopHostError::io(
                "无法创建凭据存储目录",
                "Failed to create credential data directory",
                err,
            )
        })?;
        #[cfg(unix)]
        if !existed {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.data_dir, fs::Permissions::from_mode(0o700)).map_err(
                |err| {
                    DesktopHostError::io(
                        "设置凭据存储目录权限失败",
                        "Failed to set credential data directory permissions",
                        err,
                    )
                },
            )?;
        }
        Ok(())
    }

    fn load_or_create_master_key(&self) -> Result<[u8; MASTER_KEY_LEN], DesktopHostError> {
        let key_path = self.vault_key_path();
        if key_path.exists() {
            return self.read_master_key(&key_path);
        }

        self.ensure_data_dir()?;
        let mut key = [0u8; MASTER_KEY_LEN];
        OsRng.fill_bytes(&mut key);
        write_atomic_restricted(&key_path, &key)?;
        Ok(key)
    }

    fn read_master_key(&self, key_path: &Path) -> Result<[u8; MASTER_KEY_LEN], DesktopHostError> {
        let bytes = fs::read(key_path).map_err(|err| {
            DesktopHostError::io(
                "读取本地加密主密钥失败",
                "Failed to read local vault master key",
                err,
            )
        })?;
        if bytes.len() != MASTER_KEY_LEN {
            return Err(DesktopHostError::new(
                "desktop.keyring_corrupted",
                "本地加密主密钥长度异常，凭据文件已拒绝解密",
                "Local vault master key has invalid length; refusing to decrypt",
            ));
        }
        let mut key = [0u8; MASTER_KEY_LEN];
        key.copy_from_slice(&bytes);
        Ok(key)
    }

    fn load_encrypted_store(&self) -> Result<SecretStoreMap, DesktopHostError> {
        let vault_path = self.vault_file_path();
        if !vault_path.exists() {
            return Ok(BTreeMap::new());
        }

        let key_path = self.vault_key_path();
        if !key_path.exists() {
            return Err(DesktopHostError::new(
                "desktop.keyring_corrupted",
                "缺少本地加密主密钥，无法解密凭据库",
                "Local vault master key is missing; cannot decrypt credential vault",
            ));
        }
        let key = self.read_master_key(&key_path)?;

        let raw = fs::read_to_string(&vault_path).map_err(|err| {
            DesktopHostError::io(
                "读取本地加密凭据文件失败",
                "Failed to read encrypted credential vault file",
                err,
            )
        })?;

        let envelope: EncryptedVaultEnvelope = serde_json::from_str(&raw).map_err(|_| {
            DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "本地加密凭据文件格式损坏，无法解析",
                "Encrypted credential vault file is malformed and cannot be parsed",
            )
        })?;

        if envelope.cipher != VAULT_CIPHER {
            return Err(DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "本地加密凭据文件声明了不受支持的加密算法",
                "Encrypted credential vault specifies an unsupported cipher",
            ));
        }

        let nonce_bytes = BASE64.decode(&envelope.nonce_b64).map_err(|_| {
            DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "本地加密凭据随机数编码损坏",
                "Encrypted credential vault nonce encoding is invalid",
            )
        })?;
        if nonce_bytes.len() != NONCE_LEN {
            return Err(DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "本地加密凭据随机数长度无效",
                "Encrypted credential vault nonce has invalid length",
            ));
        }

        let ciphertext = BASE64.decode(&envelope.ciphertext_b64).map_err(|_| {
            DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "本地加密凭据密文编码损坏",
                "Encrypted credential vault ciphertext encoding is invalid",
            )
        })?;

        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| {
            DesktopHostError::internal(
                "初始化 AES-256-GCM 加密器失败",
                "Failed to initialize AES-256-GCM cipher",
            )
        })?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        let plaintext = cipher.decrypt(nonce, ciphertext.as_ref()).map_err(|_| {
            DesktopHostError::new(
                "desktop.keyring_decrypt_failed",
                "凭据密文校验失败，文件可能已被篡改或主密钥不匹配",
                "Credential vault decryption failed; ciphertext may be tampered or master key mismatched",
            )
        })?;

        serde_json::from_slice::<SecretStoreMap>(&plaintext).map_err(|_| {
            DesktopHostError::new(
                "desktop.keyring_corrupted",
                "解密后的凭据数据结构异常",
                "Decrypted credential vault payload is malformed",
            )
        })
    }

    fn save_encrypted_store(&self, store: &SecretStoreMap) -> Result<(), DesktopHostError> {
        self.ensure_data_dir()?;
        let key = self.load_or_create_master_key()?;
        let plaintext = serde_json::to_vec(store).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化凭据库失败：{err}"),
                format!("Failed to serialize credential vault: {err}"),
            )
        })?;

        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);

        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| {
            DesktopHostError::internal(
                "初始化 AES-256-GCM 加密器失败",
                "Failed to initialize AES-256-GCM cipher",
            )
        })?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher.encrypt(nonce, plaintext.as_ref()).map_err(|_| {
            DesktopHostError::internal(
                "加密凭据库失败",
                "Failed to encrypt credential vault payload",
            )
        })?;

        let envelope = EncryptedVaultEnvelope {
            cipher: VAULT_CIPHER.to_string(),
            nonce_b64: BASE64.encode(nonce_bytes),
            ciphertext_b64: BASE64.encode(ciphertext),
        };
        let mut encoded = serde_json::to_vec_pretty(&envelope).map_err(|err| {
            DesktopHostError::internal(
                format!("编码凭据密文信封失败：{err}"),
                format!("Failed to encode encrypted vault envelope: {err}"),
            )
        })?;
        encoded.push(b'\n');

        write_atomic_restricted(&self.vault_file_path(), &encoded)
    }

    fn save_key_index(&self, index: &VaultKeyIndex) -> Result<(), DesktopHostError> {
        self.ensure_data_dir()?;
        let mut encoded = serde_json::to_vec_pretty(index).map_err(|err| {
            DesktopHostError::internal(
                format!("序列化凭据键名索引失败：{err}"),
                format!("Failed to serialize credential key index: {err}"),
            )
        })?;
        encoded.push(b'\n');
        write_atomic_restricted(&self.vault_index_path(), &encoded)
    }
}

#[async_trait::async_trait]
impl SecretProvider for KeyringVault {
    async fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, BilingualError> {
        match self.mode {
            KeyringBackendMode::EncryptedFileOnly => self
                .resolve_secret_ref(secret_ref)
                .map_err(BilingualError::from),
            KeyringBackendMode::OsWithEncryptedFallback => {
                let vault = self.clone();
                let owned_ref = secret_ref.to_string();
                tokio::task::spawn_blocking(move || vault.resolve_secret_ref(&owned_ref))
                    .await
                    .map_err(|err| {
                        BilingualError::new(
                            "desktop.keyring_task_failed",
                            format!("读取系统凭据任务异常中断：{err}"),
                            format!("Blocking credential lookup task failed: {err}"),
                        )
                    })?
                    .map_err(BilingualError::from)
            }
        }
    }
}

fn validate_scope_and_key(scope: &str, key: &str) -> Result<(), DesktopHostError> {
    validate_component("scope", scope)?;
    validate_component("key", key)?;
    Ok(())
}

fn validate_component(label: &str, value: &str) -> Result<(), DesktopHostError> {
    if value.trim().is_empty() || value.chars().any(char::is_control) {
        return Err(DesktopHostError::invalid_input(
            format!("凭据 `{label}` 不能为空且不能包含控制字符"),
            format!("Credential `{label}` must be non-empty and contain no control characters"),
        ));
    }
    Ok(())
}

fn remove_from_store(store: &mut SecretStoreMap, scope: &str, key: &str) -> bool {
    let mut removed = false;
    if let Some(bucket) = store.get_mut(scope) {
        removed = bucket.remove(key).is_some();
        if bucket.is_empty() {
            store.remove(scope);
        }
    }
    removed
}

fn remove_file_if_exists(path: &Path) -> Result<(), DesktopHostError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(DesktopHostError::io(
            "删除空的加密凭据文件失败",
            "Failed to remove empty encrypted credential file",
            err,
        )),
    }
}

fn invalid_secret_ref(secret_ref: &str) -> DesktopHostError {
    DesktopHostError::invalid_input(
        format!("凭据引用 `{secret_ref}` 格式无效，不能包含空段、尾部斜杠或路径穿越段"),
        format!(
            "Invalid secret reference `{secret_ref}`: empty segments, trailing slashes, and traversal segments are forbidden"
        ),
    )
}

fn validate_slash_segments<'a>(
    raw: &'a str,
    full_ref: &str,
) -> Result<Vec<&'a str>, DesktopHostError> {
    if raw.is_empty() {
        return Err(invalid_secret_ref(full_ref));
    }
    let segments: Vec<&str> = raw.split('/').collect();
    if segments
        .iter()
        .any(|seg| seg.trim().is_empty() || *seg == "." || *seg == "..")
    {
        return Err(invalid_secret_ref(full_ref));
    }
    Ok(segments)
}

fn parse_secret_ref_candidates(
    secret_ref: &str,
) -> Result<Vec<(String, String)>, DesktopHostError> {
    let mut candidates: Vec<(String, String)> = Vec::new();
    let mut push_unique = |scope: String, key: String| {
        if !scope.trim().is_empty()
            && !key.trim().is_empty()
            && !candidates.iter().any(|(s, k)| s == &scope && k == &key)
        {
            candidates.push((scope, key));
        }
    };

    if let Some(rest) = secret_ref.strip_prefix("keychain://") {
        let Some(path_part) = rest.strip_prefix("simmock/") else {
            return Err(invalid_secret_ref(secret_ref));
        };
        let parts = validate_slash_segments(path_part, secret_ref)?;
        if parts.len() < 2 {
            return Err(invalid_secret_ref(secret_ref));
        }
        let key = parts[parts.len() - 1];
        let scope = parts[..parts.len() - 1].join("/");
        push_unique(scope, key.to_string());
        push_unique("refs".to_string(), secret_ref.to_string());
        return Ok(candidates);
    }

    if let Some(rest) = secret_ref.strip_prefix("env://") {
        let parts = validate_slash_segments(rest, secret_ref)?;
        if parts.len() < 3 {
            return Err(invalid_secret_ref(secret_ref));
        }
        let key = parts[parts.len() - 1];
        let env = parts[parts.len() - 2];
        let project = parts[..parts.len() - 2].join("/");
        push_unique(format!("env:{project}:{env}"), key.to_string());
        push_unique(format!("simmock:{project}:{env}"), key.to_string());
        push_unique(format!("{project}/{env}"), key.to_string());
        push_unique("refs".to_string(), secret_ref.to_string());
        return Ok(candidates);
    }

    if secret_ref.contains("://") {
        return Err(invalid_secret_ref(secret_ref));
    }

    if secret_ref.contains('/') {
        let parts = validate_slash_segments(secret_ref, secret_ref)?;
        if parts.len() < 2 {
            return Err(invalid_secret_ref(secret_ref));
        }
        let key = parts[parts.len() - 1];
        let scope = parts[..parts.len() - 1].join("/");
        push_unique(scope, key.to_string());
        push_unique("refs".to_string(), secret_ref.to_string());
        return Ok(candidates);
    }

    if secret_ref.contains(':') {
        let parts: Vec<&str> = secret_ref.split(':').collect();
        if parts.len() < 2
            || parts
                .iter()
                .any(|seg| seg.trim().is_empty() || *seg == "." || *seg == "..")
        {
            return Err(invalid_secret_ref(secret_ref));
        }
        let key = parts[parts.len() - 1];
        let scope = parts[..parts.len() - 1].join(":");
        push_unique(scope, key.to_string());
        push_unique("refs".to_string(), secret_ref.to_string());
        return Ok(candidates);
    }

    if secret_ref == "." || secret_ref == ".." {
        return Err(invalid_secret_ref(secret_ref));
    }
    push_unique("refs".to_string(), secret_ref.to_string());
    Ok(candidates)
}

fn load_key_index(path: &Path) -> Option<VaultKeyIndex> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<VaultKeyIndex>(&raw).ok()
}

fn write_atomic_restricted(target: &Path, content: &[u8]) -> Result<(), DesktopHostError> {
    let parent = target.parent().ok_or_else(|| {
        DesktopHostError::internal(
            "凭据文件路径缺少父目录",
            "Credential file path is missing a parent directory",
        )
    })?;
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("vault");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4()));

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let mut file = opts.open(&tmp_path)?;
        file.write_all(content)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
        }

        fs::rename(&tmp_path, target)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(target, fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(DesktopHostError::io(
            "写入本地凭据文件失败",
            "Failed to write local credential file",
            err,
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn encrypted_fallback_roundtrip_persists_across_reloads() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        assert!(vault.is_fallback_active());

        let stored_in_os = vault
            .set_secret("checkout-core", "ds-orders-mysql", "s3cr3t-db-pass")
            .expect("set secret");
        assert!(!stored_in_os);
        assert!(vault.has_secret("checkout-core", "ds-orders-mysql"));
        assert_eq!(
            vault.list_secret_keys("checkout-core"),
            vec!["ds-orders-mysql".to_string()]
        );

        // Reload a fresh KeyringVault instance from the same data_dir.
        let reloaded = KeyringVault::encrypted_only(dir.path().to_path_buf());
        assert!(reloaded.has_secret("checkout-core", "ds-orders-mysql"));
        assert_eq!(
            reloaded.list_secret_keys("checkout-core"),
            vec!["ds-orders-mysql".to_string()]
        );
        assert_eq!(
            reloaded
                .get_secret_raw("checkout-core", "ds-orders-mysql")
                .expect("read secret"),
            Some("s3cr3t-db-pass".to_string())
        );

        // Export scope for worker returns only that scope's secrets.
        let exported = reloaded
            .export_scope_for_worker("checkout-core")
            .expect("export scope");
        assert_eq!(exported.len(), 1);
        assert_eq!(
            exported.get("ds-orders-mysql").map(String::as_str),
            Some("s3cr3t-db-pass")
        );
    }

    #[cfg(unix)]
    #[test]
    fn vault_key_and_encrypted_file_enforce_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new().expect("tempdir");
        let nested_dir = dir.path().join("vault-data");
        let vault = KeyringVault::encrypted_only(nested_dir.clone());
        vault
            .set_secret("proj", "API_TOKEN", "top-secret-token")
            .expect("set secret");

        let dir_mode = fs::metadata(&nested_dir)
            .expect("dir metadata")
            .permissions()
            .mode()
            & 0o777;
        let key_mode = fs::metadata(nested_dir.join(VAULT_KEY_NAME))
            .expect("key metadata")
            .permissions()
            .mode()
            & 0o777;
        let enc_mode = fs::metadata(nested_dir.join(VAULT_FILE_NAME))
            .expect("enc metadata")
            .permissions()
            .mode()
            & 0o777;

        assert_eq!(dir_mode, 0o700);
        assert_eq!(key_mode, 0o600);
        assert_eq!(enc_mode, 0o600);
    }

    #[test]
    fn vault_index_and_encrypted_envelope_contain_zero_plaintext_secrets() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        let secret_val = "smp_ultra_secret_plaintext_987654321";
        vault
            .set_secret("sync-scope", "SERVER_TOKEN", secret_val)
            .expect("set secret");

        let index_raw =
            fs::read_to_string(dir.path().join(VAULT_INDEX_NAME)).expect("read index");
        assert!(!index_raw.contains(secret_val));
        assert!(index_raw.contains("SERVER_TOKEN"));

        let enc_raw = fs::read_to_string(dir.path().join(VAULT_FILE_NAME)).expect("read vault");
        assert!(!enc_raw.contains(secret_val));
        assert!(enc_raw.contains("\"aes-256-gcm\""));
    }

    #[test]
    fn ciphertext_tampering_is_rejected_with_bilingual_error() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        vault
            .set_secret("proj", "DB_PASS", "real-password")
            .expect("set secret");

        let enc_path = dir.path().join(VAULT_FILE_NAME);
        let mut envelope: EncryptedVaultEnvelope =
            serde_json::from_str(&fs::read_to_string(&enc_path).expect("read"))
                .expect("parse envelope");
        let mut bytes = BASE64
            .decode(&envelope.ciphertext_b64)
            .expect("decode ciphertext");
        bytes[0] ^= 0xFF;
        envelope.ciphertext_b64 = BASE64.encode(bytes);
        fs::write(
            &enc_path,
            serde_json::to_vec_pretty(&envelope).expect("encode"),
        )
        .expect("write tampered");

        let err = vault
            .get_secret_raw("proj", "DB_PASS")
            .expect_err("tampered ciphertext must fail");
        assert_eq!(err.code, "desktop.keyring_decrypt_failed");
        assert!(err.message_en.is_ascii());
    }

    #[tokio::test]
    async fn secret_provider_resolves_keychain_env_and_delimited_refs() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());

        vault
            .set_secret("checkout-core", "ds-orders-mysql", "mysql-pass")
            .expect("set keychain ref");
        vault
            .set_secret(
                "refs",
                "keychain://simmock/direct/exact-ref",
                "exact-ref-pass",
            )
            .expect("set exact ref");
        vault
            .set_secret("env:checkout-core:dev", "API_KEY", "dev-api-key")
            .expect("set env ref");
        vault
            .set_secret("simmock:billing:prod", "SIGNING_KEY", "prod-signing-key")
            .expect("set simmock fallback env ref");
        vault
            .set_secret("custom-scope", "CUSTOM_TOKEN", "tok-123")
            .expect("set custom scope");

        assert_eq!(
            vault
                .require_secret("keychain://simmock/checkout-core/ds-orders-mysql")
                .await
                .expect("resolve keychain ref"),
            "mysql-pass"
        );
        assert_eq!(
            vault
                .require_secret("keychain://simmock/direct/exact-ref")
                .await
                .expect("resolve exact ref fallback"),
            "exact-ref-pass"
        );
        assert_eq!(
            vault
                .require_secret("env://checkout-core/dev/API_KEY")
                .await
                .expect("resolve env ref"),
            "dev-api-key"
        );
        assert_eq!(
            vault
                .require_secret("env://billing/prod/SIGNING_KEY")
                .await
                .expect("resolve simmock env fallback"),
            "prod-signing-key"
        );
        assert_eq!(
            vault
                .get_secret("custom-scope/CUSTOM_TOKEN")
                .await
                .expect("resolve slash ref"),
            Some("tok-123".to_string())
        );
        assert_eq!(
            vault
                .get_secret("custom-scope:CUSTOM_TOKEN")
                .await
                .expect("resolve colon ref"),
            Some("tok-123".to_string())
        );

        let missing = vault
            .require_secret("keychain://simmock/checkout-core/missing-key")
            .await
            .expect_err("missing secret must error");
        assert_eq!(missing.code, "runner.secret_not_found");
    }

    #[test]
    fn delete_secret_clears_store_and_persisted_index() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());
        vault
            .set_secret("simmock:demo:dev", "API_KEY", "secret-val")
            .expect("set");
        assert!(vault.has_secret("simmock:demo:dev", "API_KEY"));

        vault
            .delete_secret("simmock:demo:dev", "API_KEY")
            .expect("delete");
        assert!(!vault.has_secret("simmock:demo:dev", "API_KEY"));
        assert!(vault.list_secret_keys("simmock:demo:dev").is_empty());
        assert!(!dir.path().join(VAULT_FILE_NAME).exists());
        assert_eq!(
            vault
                .get_secret_raw("simmock:demo:dev", "API_KEY")
                .expect("read after delete"),
            None
        );

        let reloaded = KeyringVault::encrypted_only(dir.path().to_path_buf());
        assert!(reloaded.list_secret_keys("simmock:demo:dev").is_empty());
        assert_eq!(
            reloaded
                .get_secret_raw("simmock:demo:dev", "API_KEY")
                .expect("read after reload"),
            None
        );
    }

    #[test]
    fn rejects_malformed_secret_refs_consistently() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());

        for malformed in [
            "",
            "   ",
            "keychain://simmock/",
            "keychain://simmock/only-one",
            "keychain://simmock/checkout-core/ds-orders-mysql/",
            "keychain://simmock/checkout-core//ds-orders-mysql",
            "keychain://simmock/../escape/key",
            "keychain://other/scope/key",
            "env://",
            "env://proj",
            "env://proj/only-two",
            "env://proj/dev/API_KEY/",
            "env://proj//dev/API_KEY",
            "env://proj/../API_KEY",
            "unknown://a/b",
            "scope/",
            "/key",
            "scope//key",
            "../key",
            "scope/..",
            "scope:",
            ":key",
            "scope::key",
            "..",
            ".",
        ] {
            let err = vault
                .resolve_secret_ref(malformed)
                .expect_err(&format!("malformed ref `{malformed}` must be rejected"));
            assert_eq!(
                err.code, "desktop.invalid_input",
                "unexpected code for `{malformed}`: {err}"
            );
        }
    }

    #[test]
    fn rejects_empty_or_control_char_scope_and_key() {
        let dir = TempDir::new().expect("tempdir");
        let vault = KeyringVault::encrypted_only(dir.path().to_path_buf());

        for (scope, key) in [
            ("", "KEY"),
            ("   ", "KEY"),
            ("scope", ""),
            ("scope", "   "),
            ("bad\0scope", "KEY"),
            ("scope", "bad\nkey"),
        ] {
            let err = vault
                .set_secret(scope, key, "val")
                .expect_err("invalid input must fail");
            assert_eq!(err.code, "desktop.invalid_input");
        }
    }
}
