//! Nothing secret in an error or in a log. A program of its own: it listens to everything that is logged at the highest
//! level, by every thread.

#![allow(clippy::unwrap_used)]

// Shared with the other tests, which use more of it.
#[allow(dead_code)]
#[path = "it/fresh.rs"]
mod fresh;

use fresh::Fresh;
use sqlx::{ConnectOptions, types::Uuid};
use std::{
    io::Write,
    sync::{Arc, Mutex},
    time::Duration,
};
use vera_database::{Error, Secret, SecretId, Thing};
use vera_protocol::{DeviceKind, SpaceId};
use vera_vault::{Keyring, Kind, Owner};

const FIRST: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const SECOND: &str = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

fn ring(lines: &[&str]) -> Keyring {
    Keyring::parse(&lines.join("\n")).unwrap()
}

fn new_secret(owner: Owner, name: &str) -> Secret {
    Secret {
        id: SecretId(Uuid::new_v4()),
        owner,
        kind: Kind::Key,
        name: name.into(),
    }
}

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Everything that is logged at the highest level, and every error, of everything that can be done with a secret.
#[tokio::test]
async fn no_error_and_no_log_holds_a_value_a_key_or_a_token() {
    let log = Log::default();
    let writer = log.clone();
    // For the whole program, and for what is logged through `log` too.
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .init();

    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let own = Owner::Person(luca);
    let values = ["password-da-non-scrivere-4Hf7", "la-nuova-password-8Tq1"];
    let secret = new_secret(own, "Posta");
    let mut errors = Vec::new();
    let mut note = |error: Error| errors.push(format!("{error} {error:?}"));

    t.db.add_secret(&keys, luca, &secret, values[0].as_bytes())
        .await
        .unwrap();
    // Twice, a name too long, too large a value, a space that is not there, and somebody else's.
    note(
        t.db.add_secret(&keys, luca, &secret, values[0].as_bytes())
            .await
            .unwrap_err(),
    );
    let long = new_secret(own, &"n".repeat(201));
    note(
        t.db.add_secret(&keys, luca, &long, values[0].as_bytes())
            .await
            .unwrap_err(),
    );
    let large = values[0].repeat(100_000);
    note(
        t.db.add_secret(&keys, luca, &secret, large.as_bytes())
            .await
            .unwrap_err(),
    );
    let nowhere = new_secret(Owner::Space(SpaceId::new()), "Posta");
    note(
        t.db.add_secret(&keys, luca, &nowhere, values[0].as_bytes())
            .await
            .unwrap_err(),
    );
    note(t.db.use_secret(&keys, sara, secret.id).await.unwrap_err());
    note(
        t.db.change_secret(&keys, sara, secret.id, values[1].as_bytes())
            .await
            .unwrap_err(),
    );
    // The wrong master key.
    note(
        t.db.use_secret(&ring(&[SECOND]), luca, secret.id)
            .await
            .unwrap_err(),
    );
    t.db.use_secret(&keys, luca, secret.id).await.unwrap();
    t.db.change_secret(&keys, luca, secret.id, values[1].as_bytes())
        .await
        .unwrap();
    t.db.rotate_key(&keys, own).await.unwrap();
    assert!(t.db.reseal(&keys, own, 10).await.unwrap().is_over());
    let rewrapped = t.db.rewrap(&ring(&[SECOND, FIRST]), 10).await.unwrap();
    assert_eq!(rewrapped.left, 0);
    let anthropic = Thing::Provider("anthropic".into());
    let (session, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let (id, token) =
        t.db.give_token(
            luca,
            session,
            std::slice::from_ref(&anthropic),
            Duration::from_secs(60),
        )
        .await
        .unwrap()
        .unwrap();
    t.db.token_grant(token.expose(), &anthropic).await.unwrap();
    t.db.tokens(luca).await.unwrap();
    note(t.db.revoke_token(sara, id).await.unwrap_err());
    t.db.revoke_token(luca, id).await.unwrap();
    // A damaged row.
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("update secret set sealed = set_byte(sealed, 30, get_byte(sealed, 30) # 1)")
        .execute(&mut db)
        .await
        .unwrap();
    note(
        t.db.use_secret(&ring(&[SECOND]), luca, secret.id)
            .await
            .unwrap_err(),
    );
    note(Keyring::parse(&format!("{FIRST}x")).unwrap_err().into());

    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    // The log is listening: it has the statements.
    assert!(log.contains("insert into secret "), "{}", log.len());
    let said = format!("{log}\n{}", errors.join("\n"));
    let hex = |bytes: &[u8]| {
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let random = token.expose().trim_start_matches("vera_run_");
    let mut hidden = vec![FIRST.to_owned(), SECOND.to_owned(), random.to_owned()];
    for bytes in [&[1; 32][..], &[2; 32][..], random.as_bytes()]
        .into_iter()
        .chain(values.map(str::as_bytes))
    {
        hidden.push(hex(bytes));
        // As a slice of bytes prints.
        let listed = format!("{bytes:?}");
        hidden.push(listed.trim_matches(['[', ']']).to_owned());
    }
    hidden.extend(values.map(str::to_owned));
    for secret in hidden {
        assert!(!said.contains(&secret), "{secret}");
    }
    t.end().await;
}
