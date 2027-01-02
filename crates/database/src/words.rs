//! How the values of the protocol are written in their columns.

use crate::{Error, Result};
use vera_protocol::{DeviceKind, Ending, Media, Reach, Role, SpaceKind, System};
use vera_vault::Kind;

use crate::Deed;

pub(crate) trait Word: Copy + PartialEq + 'static {
    const ALL: &'static [(Self, &'static str)];

    fn word(self) -> &'static str {
        Self::ALL
            .iter()
            .find(|(value, _)| *value == self)
            .map_or("", |(_, word)| word)
    }

    /// The tables allow only these words, so another one means that this program is older than the database.
    fn read(word: &str) -> Result<Self> {
        let known = Self::ALL.iter().find(|(_, known)| *known == word);
        known.map(|(value, _)| *value).ok_or_else(|| {
            Error::Database(sqlx::Error::Decode(format!("unknown word {word:?}").into()))
        })
    }
}

impl Word for Media {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Png, "png"),
        (Self::Jpeg, "jpeg"),
        (Self::Gif, "gif"),
        (Self::Webp, "webp"),
        (Self::Pdf, "pdf"),
        (Self::Other, "other"),
    ];
}
impl Word for SpaceKind {
    const ALL: &'static [(Self, &'static str)] =
        &[(Self::Personal, "personal"), (Self::Team, "team")];
}
impl Word for Role {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Owner, "owner"),
        (Self::Admin, "admin"),
        (Self::Member, "member"),
        (Self::Guest, "guest"),
    ];
}
impl Word for Reach {
    const ALL: &'static [(Self, &'static str)] =
        &[(Self::Private, "private"), (Self::Space, "space")];
}
impl Word for Ending {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Done, "done"),
        (Self::Stopped, "stopped"),
        (Self::Failed, "failed"),
    ];
}
impl Word for DeviceKind {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Desktop, "desktop"),
        (Self::Phone, "phone"),
        (Self::Program, "program"),
    ];
}
impl Word for System {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Mac, "mac"),
        (Self::Windows, "windows"),
        (Self::Linux, "linux"),
        (Self::Iphone, "iphone"),
        (Self::Android, "android"),
    ];
}
impl Word for Kind {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Key, Self::Key.word()),
        (Self::Token, Self::Token.word()),
        (Self::ProviderAccount, Self::ProviderAccount.word()),
    ];
}
impl Word for Deed {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Added, "added"),
        (Self::Changed, "changed"),
        (Self::Removed, "removed"),
        (Self::Used, "used"),
    ];
}
