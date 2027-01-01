//! What the system keeps for a program on a device: the session, and the key of each copy.

use std::sync::Arc;

use keyring_core::{CredentialStore, Entry};

use crate::Vault;

/// The name everything is kept under, which the system says when it asks the person about the keychain.
const SERVICE: &str = "Vera";

/// The keychain of the system, for one program: two programs never read each other's session.
pub struct Keychain {
    /// Before the name of each item: a build of another identifier keeps items of its own.
    identifier: String,
}

impl Keychain {
    pub fn new(identifier: &str) -> Self {
        Self {
            identifier: identifier.into(),
        }
    }

    fn entry(&self, name: &str) -> keyring_core::Result<Entry> {
        if keyring_core::get_default_store().is_none() {
            keyring_core::set_default_store(store()?);
        }
        Entry::new(SERVICE, &format!("{} {name}", self.identifier))
    }
}

impl Vault for Keychain {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        match self.entry(name).and_then(|entry| entry.get_secret()) {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        let done = self.entry(name).and_then(|entry| entry.set_secret(secret));
        done.map_err(|error| error.to_string())
    }

    fn erase(&self, name: &str) -> Result<(), String> {
        match self.entry(name).and_then(|entry| entry.delete_credential()) {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

fn store() -> keyring_core::Result<Arc<CredentialStore>> {
    #[cfg(target_os = "macos")]
    let store = apple_native_keyring_store::keychain::Store::new()?;
    #[cfg(target_os = "ios")]
    let store = apple_native_keyring_store::protected::Store::new()?;
    #[cfg(target_os = "windows")]
    let store = windows_native_keyring_store::Store::new()?;
    #[cfg(target_os = "android")]
    let store = android_native_keyring_store::Store::new()?;
    #[cfg(all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    ))]
    let store = zbus_secret_service_keyring_store::Store::new()?;
    Ok(store)
}
