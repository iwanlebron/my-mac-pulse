use super::{tr, RemoteServer, StoredConfig};
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use std::path::Path;
use zeroize::Zeroizing;

const SERVICE: &str = "com.iwanlebron.mymacpulse.ssh";
const ITEM_NOT_FOUND: i32 = -25300;

fn keychain_error(error: security_framework::base::Error) -> String {
    format!(
        "{} ({})",
        tr("无法访问 macOS 钥匙串", "Cannot access macOS Keychain"),
        error.code()
    )
}

impl RemoteServer {
    // A credential must never follow a profile to another login or private key.
    fn account(&self) -> Option<String> {
        let id = self.credential_id.as_deref()?;
        let path = (self.auth_type == "key").then_some(self.private_key_path.as_deref());
        serde_json::to_string(&(
            id,
            &self.id,
            &self.host,
            self.port,
            &self.username,
            &self.auth_type,
            path,
        ))
        .ok()
    }

    pub(super) fn prepare_edit(&mut self, old: Option<&RemoteServer>) {
        // Never take a Keychain reference from the webview.
        self.credential_id = old.and_then(|s| s.credential_id.clone());
        let keep = match self.auth_type.as_str() {
            "password" => {
                self.passphrase = None;
                self.password.is_none()
            }
            "key" => {
                self.password = None;
                self.passphrase.is_none()
            }
            _ => {
                self.password = None;
                self.passphrase = None;
                false
            }
        };
        if !keep || self.account() != old.and_then(Self::account) {
            self.credential_id = None;
        }
    }

    pub(super) fn load_secret(&self) -> Result<Option<Zeroizing<String>>, String> {
        let Some(account) = self.account() else {
            return Ok(None);
        };
        let bytes =
            Zeroizing::new(get_generic_password(SERVICE, &account).map_err(keychain_error)?);
        let value = std::str::from_utf8(&bytes)
            .map_err(|_| tr("钥匙串凭据格式错误", "Invalid Keychain credential").to_string())?;
        Ok(Some(Zeroizing::new(value.to_owned())))
    }
}

fn remove(account: &str) -> Result<(), String> {
    match delete_generic_password(SERVICE, account) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ITEM_NOT_FOUND => Ok(()),
        Err(e) => Err(keychain_error(e)),
    }
}

fn write_config(path: &Path, config: &StoredConfig) -> std::io::Result<()> {
    let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(file.as_file_mut(), config)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

// Write new items under fresh references, verify, then commit the JSON atomically.
// On failure the previous file and all its Keychain items remain usable.
pub(super) fn commit(
    path: &Path,
    current: &mut StoredConfig,
    mut next: StoredConfig,
) -> Result<(), String> {
    let mut created = Vec::new();
    let result = (|| {
        for server in &mut next.servers {
            let password = server.password.take().map(Zeroizing::new);
            let passphrase = server.passphrase.take().map(Zeroizing::new);
            let secret = match server.auth_type.as_str() {
                "password" => password,
                "key" => passphrase,
                _ => None,
            };
            let Some(secret) = secret.filter(|s| !s.is_empty()) else {
                continue;
            };
            server.credential_id = Some(uuid::Uuid::new_v4().to_string());
            let account = server
                .account()
                .ok_or_else(|| tr("凭据标识无效", "Invalid credential reference").to_string())?;
            set_generic_password(SERVICE, &account, secret.as_bytes()).map_err(keychain_error)?;
            created.push(account);
            if server.load_secret()?.as_deref() != Some(&*secret) {
                return Err(tr("钥匙串写入校验失败", "Keychain verification failed").to_string());
            }
        }
        write_config(path, &next).map_err(|e| e.to_string())
    })();
    if let Err(err) = result {
        for account in created {
            let _ = remove(&account);
        }
        return Err(err);
    }

    let previous = std::mem::replace(current, next);
    let retained: std::collections::HashSet<_> = current
        .servers
        .iter()
        .filter_map(RemoteServer::account)
        .collect();
    for account in previous.servers.iter().filter_map(RemoteServer::account) {
        if !retained.contains(&account) {
            remove(&account)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> RemoteServer {
        serde_json::from_value(serde_json::json!({
            "name": "example",
            "id": "test",
            "host": "host.invalid",
            "username": "example",
            "group_id": "default",
            "credential_id": "test-id"
        }))
        .unwrap()
    }

    #[test]
    fn explicit_input_is_never_serialized() {
        let mut s = sample();
        s.password = Some("test-secret".into());
        s.passphrase = Some("test-passphrase".into());
        let json = serde_json::to_value(&s).unwrap();
        assert!(json.get("password").is_none() && json.get("passphrase").is_none());
    }

    #[test]
    fn edits_do_not_redirect_or_inject_saved_credentials() {
        let s = sample();
        let mut edit = s.clone();
        edit.name = "renamed".into();
        edit.note = Some("changed".into());
        edit.credential_id = Some("untrusted".into());
        edit.prepare_edit(Some(&s));
        assert_eq!(edit.credential_id, s.credential_id);
        for field in ["host", "port", "username", "auth_type", "password"] {
            let mut edit = s.clone();
            match field {
                "host" => edit.host = "other.invalid".into(),
                "port" => edit.port = 2222,
                "username" => edit.username = "other".into(),
                "auth_type" => edit.auth_type = "agent".into(),
                _ => edit.password = Some(String::new()),
            }
            edit.prepare_edit(Some(&s));
            assert!(edit.credential_id.is_none());
        }
        edit.prepare_edit(None);
        assert!(edit.credential_id.is_none());
    }

    #[test]
    #[ignore = "requires an unlocked local macOS Keychain"]
    fn macos_keychain_roundtrip_and_rollback() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("profiles.json");
        let mut config = StoredConfig {
            groups: vec![],
            servers: vec![],
        };
        let mut next = config.clone();
        let mut s = sample();
        s.credential_id = None;
        s.password = Some(uuid::Uuid::new_v4().to_string());
        next.servers.push(s.clone());
        commit(&path, &mut config, next).unwrap();
        let saved: StoredConfig = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let saved = &saved.servers[0];
        let account = saved.account().unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(saved.password.is_none());
        assert!(saved.load_secret().unwrap().as_deref() == s.password.as_ref());
        let mut next = config.clone();
        next.servers[0].password = Some("replacement".into());
        assert!(commit(temp.path(), &mut config, next).is_err());
        assert!(config.servers[0].load_secret().unwrap().as_deref() == s.password.as_ref());
        let mut next = config.clone();
        next.servers.clear();
        commit(&path, &mut config, next).unwrap();
        assert!(
            matches!(get_generic_password(SERVICE, &account), Err(e) if e.code() == ITEM_NOT_FOUND)
        );
    }
}
