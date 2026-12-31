//! The key of each copy, kept by the system and made the first time it is asked for.

use std::error::Error;
use std::sync::Arc;

use keyring_core::{CredentialStore, Entry};
use vera_device::Key;

const SERVICE: &str = "com.letsrebase.vera";

/// The key filed under `name`.
pub fn key(name: &str) -> Result<Key, Box<dyn Error>> {
    keyring_core::set_default_store(store()?);
    let entry = Entry::new(SERVICE, name)?;
    match entry.get_secret() {
        Ok(secret) => Ok(Key::new(secret.as_slice().try_into()?)),
        // Only when there is none: a keychain that is locked must not get a second key over the first.
        Err(keyring_core::Error::NoEntry) => {
            let key = Key::generate()?;
            entry.set_secret(key.as_bytes())?;
            Ok(key)
        }
        Err(error) => Err(error.into()),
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
