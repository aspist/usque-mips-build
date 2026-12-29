//! File-backed `SecretVault` for the OpenWrt port of usque-engine.
//!
//! The desktop Linux build stores identities in the D-Bus Secret Service
//! (libsecret-1 + gnome-keyring), which does not exist on OpenWrt. This vault
//! keeps each `SecretRecord` as a 0600 file under a 0700 root-owned directory
//! created by the procd init script, so the private directory already provides
//! the same single-owner boundary. Credentials are still zeroized on read.
//!
//! Injected as `crates/usque-engine/src/openwrt_vault.rs` by the cross-build
//! workflow; it is never committed to the upstream repository. IO is bounded
//! by `SecretRecord`'s 2560-byte limit and a single small directory, so
//! synchronous file access inside the async trait methods is acceptable here.

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

use async_trait::async_trait;
use usque_platform::{SecretRecord, SecretVault, VaultError};
use uuid::Uuid;
use zeroize::Zeroizing;

pub struct OpenWrtFileVault {
    root: PathBuf,
}

impl OpenWrtFileVault {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn record_path(&self, profile_id: Uuid, record: SecretRecord) -> PathBuf {
        self.root
            .join(profile_id.to_string())
            .join(record.key())
    }

    fn unavailable(&self, error: std::io::Error) -> VaultError {
        VaultError::Unavailable(format!("openwrt vault io: {error}"))
    }

    fn private_dir(&self, path: &Path) -> Result<(), VaultError> {
        let dir = path
            .parent()
            .ok_or_else(|| VaultError::Platform("vault record has no parent".to_owned()))?;
        fs::create_dir_all(dir).map_err(|e| self.unavailable(e))?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| self.unavailable(e))?;
        Ok(())
    }
}

#[async_trait]
impl SecretVault for OpenWrtFileVault {
    async fn put(
        &self,
        profile_id: Uuid,
        record: SecretRecord,
        value: &[u8],
    ) -> Result<(), VaultError> {
        if value.is_empty() || value.len() > 2560 {
            return Err(VaultError::InvalidSecretSize);
        }
        let path = self.record_path(profile_id, record);
        self.private_dir(&path)?;
        fs::write(&path, value).map_err(|e| self.unavailable(e))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|e| self.unavailable(e))?;
        Ok(())
    }

    async fn get(
        &self,
        profile_id: Uuid,
        record: SecretRecord,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, VaultError> {
        match fs::read(self.record_path(profile_id, record)) {
            Ok(value) => Ok(Some(Zeroizing::new(value))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(self.unavailable(error)),
        }
    }

    async fn delete(&self, profile_id: Uuid, record: SecretRecord) -> Result<(), VaultError> {
        match fs::remove_file(self.record_path(profile_id, record)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(self.unavailable(error)),
        }
    }
}
