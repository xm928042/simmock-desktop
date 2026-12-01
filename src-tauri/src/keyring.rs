use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

const SERVICE_PREFIX: &str = "dev.simmock.desktop";

#[derive(Default)]
struct SecretState {
    fallback_active: bool,
    scopes: HashMap<String, HashMap<String, String>>,
    tracked_keys: HashMap<String, HashSet<String>>,
}

#[derive(Clone, Default)]
pub struct KeyringVault {
    inner: Arc<Mutex<SecretState>>,
}

impl KeyringVault {
    pub fn is_fallback_active(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.fallback_active)
            .unwrap_or(true)
    }

    pub fn set_secret(&self, scope: &str, key: &str, value: &str) -> bool {
        let service = format!("{SERVICE_PREFIX}:{scope}");
        let mut stored_in_os = false;

        if let Ok(entry) = keyring::Entry::new(&service, key) {
            if entry.set_password(value).is_ok() {
                stored_in_os = true;
            }
        }

        if let Ok(mut guard) = self.inner.lock() {
            guard
                .tracked_keys
                .entry(scope.to_string())
                .or_default()
                .insert(key.to_string());
            guard
                .scopes
                .entry(scope.to_string())
                .or_default()
                .insert(key.to_string(), value.to_string());
            if !stored_in_os {
                guard.fallback_active = true;
            }
        }
        stored_in_os
    }

    pub fn delete_secret(&self, scope: &str, key: &str) {
        let service = format!("{SERVICE_PREFIX}:{scope}");
        if let Ok(entry) = keyring::Entry::new(&service, key) {
            let _ = entry.delete_credential();
        }
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(bucket) = guard.scopes.get_mut(scope) {
                bucket.remove(key);
            }
            if let Some(keys) = guard.tracked_keys.get_mut(scope) {
                keys.remove(key);
            }
        }
    }

    pub fn list_secret_keys(&self, scope: &str) -> Vec<String> {
        let mut keys: Vec<String> = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.tracked_keys.get(scope).map(|s| s.iter().cloned().collect()))
            .unwrap_or_default();
        keys.sort();
        keys
    }

    pub fn export_all_scopes(&self) -> HashMap<String, HashMap<String, String>> {
        self.inner
            .lock()
            .map(|g| g.scopes.clone())
            .unwrap_or_default()
    }

    pub async fn sync_to_sidecar(&self, port: u16, token: &str) {
        if port == 0 || token.is_empty() {
            return;
        }
        let payload = self.export_all_scopes();
        let url = format!("http://127.0.0.1:{port}/internal/secrets");
        if let Ok(client) = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(2))
            .build()
        {
            let _ = client
                .put(url)
                .header("X-Sidecar-Token", token)
                .json(&payload)
                .send()
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_deletes_tracked_keys_without_panicking() {
        let vault = KeyringVault::default();
        let _ = vault.set_secret("simmock:demo:dev", "API_KEY", "secret-val");
        assert_eq!(
            vault.list_secret_keys("simmock:demo:dev"),
            vec!["API_KEY".to_string()]
        );
        vault.delete_secret("simmock:demo:dev", "API_KEY");
        assert!(vault.list_secret_keys("simmock:demo:dev").is_empty());
    }
}
