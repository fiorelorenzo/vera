//! The copy on the device: SQLite, with everything a person wrote sealed one value at a time.
//!
//! Sealing values and not the whole file keeps the build to the plain SQLite that compiles everywhere and a cipher
//! written in Rust, with no OpenSSL to build for phones. What stays readable is ids, numbers, sizes and whether a
//! message is still waiting; titles, texts, names and authors are not.

use std::fmt;
use std::path::Path;
use std::time::Duration;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use vera_protocol::{
    AccountId, ActionId, ConversationId, Ending, Event, FileId, FileRef, FromDevice, MessageId,
    Piece, Refusal, RequestId, Space, Summary, What,
};

use crate::Error;
use crate::view::{Draft, Team};

/// The secret that opens a copy. The caller keeps it, in the keychain of the system.
#[derive(Clone)]
pub struct Key([u8; 32]);

impl Key {
    pub fn new(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub fn generate() -> Result<Self, Error> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| Error::Random)?;
        Ok(Self(bytes))
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Debug for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Key")
    }
}

/// What the person asked for that the server has not confirmed yet, or has refused.
#[derive(Debug, Clone)]
pub(crate) struct Item {
    /// A `Say` or a `Start`.
    pub send: FromDevice,
    /// When it was written, in milliseconds since 1970.
    pub at: i64,
    /// The server has it as this event, which has not arrived yet.
    pub taken: Option<i64>,
    pub refused: Option<Refusal>,
}

impl Item {
    /// What tells it apart: its conversation, and the message of its words, the id of its action, or the conversation
    /// again of a `Start`. The id of a message is one only in its conversation.
    pub fn key(&self) -> (ConversationId, Uuid) {
        let id = match (self.words(), self.action()) {
            (Some((message, _)), _) => message.0,
            (None, Some(action)) => action.0,
            (None, None) => self.conversation().0,
        };
        (self.conversation(), id)
    }

    pub fn conversation(&self) -> ConversationId {
        match &self.send {
            FromDevice::Say { conversation, .. }
            | FromDevice::Queue { conversation, .. }
            | FromDevice::Start { conversation, .. }
            | FromDevice::Read { conversation, .. }
            | FromDevice::Open { conversation, .. }
            | FromDevice::Review { conversation }
            | FromDevice::ReviewFile { conversation, .. }
            | FromDevice::Merge { conversation, .. }
            | FromDevice::SendNow { conversation, .. }
            | FromDevice::TakeBack { conversation, .. }
            | FromDevice::Stop { conversation, .. }
            | FromDevice::Decide { conversation, .. }
            | FromDevice::Answer { conversation, .. }
            | FromDevice::Dismiss { conversation, .. }
            | FromDevice::StopRunning { conversation, .. }
            | FromDevice::AnswerOffer { conversation, .. }
            | FromDevice::WorkIn { conversation, .. }
            | FromDevice::SetMode { conversation, .. }
            | FromDevice::SetFolder { conversation, .. }
            | FromDevice::Seen { conversation, .. } => *conversation,
            // Nothing else is ever queued.
            FromDevice::Hello { .. } => ConversationId(Uuid::nil()),
        }
    }

    /// The id of the action it is, when it is neither words nor a new conversation.
    pub fn action(&self) -> Option<ActionId> {
        match self.send {
            FromDevice::SendNow { action, .. }
            | FromDevice::TakeBack { action, .. }
            | FromDevice::Stop { action, .. }
            | FromDevice::Decide { action, .. }
            | FromDevice::Answer { action, .. }
            | FromDevice::Dismiss { action, .. }
            | FromDevice::StopRunning { action, .. }
            | FromDevice::AnswerOffer { action, .. }
            | FromDevice::WorkIn { action, .. }
            | FromDevice::SetMode { action, .. }
            | FromDevice::SetFolder { action, .. }
            | FromDevice::Merge { action, .. }
            | FromDevice::Seen { action, .. } => Some(action),
            // Named one by one: an action taken for none is filed as its conversation, never leaves the queue and holds
            // back all that follows.
            FromDevice::Hello { .. }
            | FromDevice::Read { .. }
            | FromDevice::Start { .. }
            | FromDevice::Say { .. }
            | FromDevice::Queue { .. }
            | FromDevice::Open { .. }
            | FromDevice::Review { .. }
            | FromDevice::ReviewFile { .. } => None,
        }
    }

    /// The files that leave with its words.
    pub fn files(&self) -> &[FileId] {
        match &self.send {
            FromDevice::Say { files, .. } | FromDevice::Queue { files, .. } => files,
            _ => &[],
        }
    }

    /// The text of the words it carries.
    pub fn words(&self) -> Option<(MessageId, &str)> {
        match &self.send {
            FromDevice::Say { message, text, .. } | FromDevice::Queue { message, text, .. } => {
                Some((*message, text))
            }
            _ => None,
        }
    }

    pub fn is_start(&self) -> bool {
        matches!(self.send, FromDevice::Start { .. })
    }

    /// Still has to reach the server.
    pub fn to_send(&self) -> bool {
        self.taken.is_none() && self.refused.is_none()
    }
}

/// An ending as the table of turns writes it.
fn word(ending: Ending) -> &'static str {
    match ending {
        Ending::Done => "done",
        Ending::Stopped => "stopped",
        Ending::Failed => "failed",
    }
}

#[derive(Serialize, Deserialize)]
struct Queued<S> {
    at: i64,
    send: S,
}

const TABLES: &str = "
    CREATE TABLE IF NOT EXISTS about (name TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
    -- `unread` names the program that wrote events of it that it could not understand.
    CREATE TABLE IF NOT EXISTS conversation (id BLOB PRIMARY KEY, summary BLOB NOT NULL, unread TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS event (
        conversation BLOB NOT NULL, n INTEGER NOT NULL, message BLOB, body BLOB NOT NULL, PRIMARY KEY (conversation, n)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS event_message ON event (conversation, message);
    -- The answers that are being written, and what has come of their text.
    CREATE TABLE IF NOT EXISTS answer (
        conversation BLOB NOT NULL, message BLOB NOT NULL, PRIMARY KEY (conversation, message)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS piece (
        conversation BLOB NOT NULL, message BLOB NOT NULL, until INTEGER NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY (conversation, message, until)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS queue (
        seq INTEGER PRIMARY KEY, id BLOB NOT NULL, conversation BLOB NOT NULL, body BLOB NOT NULL,
        taken INTEGER, refused TEXT, UNIQUE (conversation, id)
    );
    -- The requests that wait for the person, and how the last turn of each conversation ended: what the list says of it
    -- without reading it.
    CREATE TABLE IF NOT EXISTS asking (
        conversation BLOB NOT NULL, request BLOB NOT NULL, PRIMARY KEY (conversation, request)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS turn (conversation BLOB PRIMARY KEY, ending TEXT NOT NULL) WITHOUT ROWID;
    -- What was begun and not sent. The nil id is the field that starts a new conversation.
    CREATE TABLE IF NOT EXISTS draft (conversation BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
    -- The comments on changes that were written and not sent, as the page wrote them.
    CREATE TABLE IF NOT EXISTS comment (conversation BLOB PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
    -- Files the person attached, sent or opened. `place` is their order in a field, nothing once they left it.
    CREATE TABLE IF NOT EXISTS file (
        id BLOB PRIMARY KEY, conversation BLOB NOT NULL, place INTEGER, meta BLOB NOT NULL, body BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS file_conversation ON file (conversation);
";

/// Seals and opens values. Each is bound to the row it is in, so that it cannot be moved to another.
struct Seal(XChaCha20Poly1305);

impl Seal {
    fn place(table: &str, id: &[u8], n: i64) -> Vec<u8> {
        [table.as_bytes(), &[0], id, &n.to_be_bytes()].concat()
    }

    fn close(&self, place: &[u8], value: &impl Serialize) -> Result<Vec<u8>, Error> {
        let plain = serde_json::to_vec(value).map_err(|_| Error::Damaged)?;
        self.seal(place, &plain)
    }

    /// The same for bytes that are sealed as they are, as the content of a file.
    fn seal(&self, place: &[u8], plain: &[u8]) -> Result<Vec<u8>, Error> {
        let mut nonce = [0; 24];
        getrandom::fill(&mut nonce).map_err(|_| Error::Random)?;
        let sealed = self
            .0
            .encrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: plain,
                    aad: place,
                },
            )
            .map_err(|_| Error::Damaged)?;
        Ok([nonce.as_slice(), &sealed].concat())
    }

    fn open<T: DeserializeOwned>(&self, place: &[u8], blob: &[u8]) -> Result<T, Error> {
        let plain = self.unseal(place, blob)?;
        serde_json::from_slice(&plain).map_err(|_| Error::Damaged)
    }

    fn unseal(&self, place: &[u8], blob: &[u8]) -> Result<Vec<u8>, Error> {
        let (nonce, sealed) = blob.split_first_chunk::<24>().ok_or(Error::Damaged)?;
        let plain = self
            .0
            .decrypt(
                &XNonce::from(*nonce),
                Payload {
                    msg: sealed,
                    aad: place,
                },
            )
            .map_err(|_| Error::Damaged)?;
        Ok(plain)
    }
}

pub(crate) struct Store {
    db: Connection,
    seal: Seal,
}

impl Store {
    pub fn open(path: &Path, key: &Key) -> Result<Self, Error> {
        Self::open_locked(path, key).map_err(|error| match &error {
            Error::Storage(cause)
                if matches!(
                    cause.sqlite_error_code(),
                    Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                ) =>
            {
                Error::InUse
            }
            _ => error,
        })
    }

    /// Takes the copy for this process alone, before anything of it is read: two would each keep their own queue and
    /// count, and write over one another.
    fn open_locked(path: &Path, key: &Key) -> Result<Self, Error> {
        let mut db = Connection::open(path)?;
        let seal = Seal(XChaCha20Poly1305::new(&key.0.into()));
        // A program that is just closing is given a moment.
        db.busy_timeout(Duration::from_secs(1))?;
        // What is erased is overwritten, and a commit is on disk before anything is said about it.
        db.execute_batch(
            "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
             PRAGMA secure_delete = ON;",
        )?;
        // In this mode the lock that the first writer takes stays until the connection closes.
        let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
        tx.execute_batch(TABLES)?;
        let place = Seal::place("about", b"check", 0);
        let check: Option<Vec<u8>> = tx
            .query_row("SELECT value FROM about WHERE name = 'check'", [], |row| {
                row.get(0)
            })
            .optional()?;
        match check {
            Some(blob) => {
                seal.open::<()>(&place, &blob)
                    .map_err(|_| Error::WrongKey)?;
            }
            None => {
                tx.execute(
                    "INSERT INTO about (name, value) VALUES ('check', ?)",
                    [seal.close(&place, &())?],
                )?;
            }
        }
        tx.commit()?;
        Ok(Self { db, seal })
    }

    /// Everything written by `change` is on disk together, or none of it.
    pub fn write<T>(
        &mut self,
        change: impl FnOnce(&Writing<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let writing = Writing {
            tx: self.db.transaction()?,
            seal: &self.seal,
        };
        let done = change(&writing)?;
        writing.tx.commit()?;
        Ok(done)
    }

    /// Text that is still arriving is written without waiting for the disk: it survives the app being stopped, and
    /// after a power cut the server has it anyway.
    pub fn piece(
        &mut self,
        conversation: ConversationId,
        message: MessageId,
        until: u64,
        text: &str,
    ) -> Result<(), Error> {
        let (talk, message) = (conversation.0.as_bytes(), message.0.as_bytes());
        let place = Seal::place("piece", &[*talk, *message].concat(), until as i64);
        let body = self.seal.close(&place, &text)?;
        self.db.execute_batch("PRAGMA synchronous = NORMAL")?;
        let done = self
            .db
            .prepare_cached(
                "INSERT OR REPLACE INTO piece (conversation, message, until, body) VALUES (?, ?, ?, ?)",
            )
            .and_then(|mut insert| insert.execute(params![talk, message, until as i64, body]));
        self.db.execute_batch("PRAGMA synchronous = FULL")?;
        done?;
        Ok(())
    }

    /// Keeps a draft, or forgets it when nothing is in it. It is written at each key the person presses, so without
    /// waiting for the disk, like text that arrives: it survives the app being stopped.
    pub fn draft(&mut self, draft: &Draft) -> Result<(), Error> {
        self.db.execute_batch("PRAGMA synchronous = NORMAL")?;
        let done = self.write(|copy| copy.draft(draft));
        self.db.execute_batch("PRAGMA synchronous = FULL")?;
        done
    }

    /// Keeps the comments of a conversation that were not sent, or forgets them when there are none. Written as often as
    /// a draft, and as a draft.
    pub fn set_comments(&mut self, conversation: ConversationId, text: &str) -> Result<(), Error> {
        self.db.execute_batch("PRAGMA synchronous = NORMAL")?;
        let done = self.write(|copy| copy.comments(conversation, text));
        self.db.execute_batch("PRAGMA synchronous = FULL")?;
        done
    }

    pub fn comments(&self, conversation: ConversationId) -> Result<String, Error> {
        let id = conversation.0.as_bytes();
        let blob: Option<Vec<u8>> = self
            .db
            .query_row(
                "SELECT body FROM comment WHERE conversation = ?",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(blob
            .map(|blob| self.seal.open(&Seal::place("comment", id, 0), &blob))
            .transpose()?
            .unwrap_or_default())
    }

    /// Leaves nothing of what was erased in the log beside the database.
    pub fn scrub(&self) -> Result<(), Error> {
        self.db
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

    fn about<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>, Error> {
        let blob: Option<Vec<u8>> = self
            .db
            .query_row("SELECT value FROM about WHERE name = ?", [name], |row| {
                row.get(0)
            })
            .optional()?;
        blob.map(|blob| {
            self.seal
                .open(&Seal::place("about", name.as_bytes(), 0), &blob)
        })
        .transpose()
    }

    pub fn account(&self) -> Result<Option<AccountId>, Error> {
        self.about("account")
    }

    pub fn spaces(&self) -> Result<Vec<Space>, Error> {
        Ok(self.about("spaces")?.unwrap_or_default())
    }

    pub fn team(&self) -> Result<Team, Error> {
        Ok(self.about("team")?.unwrap_or_default())
    }

    /// Every conversation, with the number of the last event held of it and who could not read some of it.
    pub fn conversations(&self) -> Result<Vec<(Summary, i64, Option<String>)>, Error> {
        let mut select = self.db.prepare(
            "SELECT id, summary, (SELECT COALESCE(MAX(n), 0) FROM event WHERE conversation = conversation.id), unread
             FROM conversation",
        )?;
        let mut rows = select.query([])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let id: [u8; 16] = row.get(0)?;
            let blob: Vec<u8> = row.get(1)?;
            let place = Seal::place("conversation", &id, 0);
            all.push((self.seal.open(&place, &blob)?, row.get(2)?, row.get(3)?));
        }
        Ok(all)
    }

    /// The requests that wait, by conversation.
    pub fn asking(&self) -> Result<Vec<(ConversationId, RequestId)>, Error> {
        let mut select = self
            .db
            .prepare("SELECT conversation, request FROM asking")?;
        let rows = select.query_map([], |row| {
            let conversation = ConversationId(Uuid::from_bytes(row.get(0)?));
            Ok((conversation, RequestId(Uuid::from_bytes(row.get(1)?))))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// How the last turn of each conversation ended, when nothing was written to its agent since.
    pub fn turns(&self) -> Result<Vec<(ConversationId, Ending)>, Error> {
        let mut select = self.db.prepare("SELECT conversation, ending FROM turn")?;
        let rows = select.query_map([], |row| {
            let conversation = ConversationId(Uuid::from_bytes(row.get(0)?));
            Ok((conversation, row.get::<_, String>(1)?))
        })?;
        let mut all = Vec::new();
        for row in rows {
            let (conversation, ending) = row?;
            let ending = match ending.as_str() {
                "done" => Ending::Done,
                "stopped" => Ending::Stopped,
                _ => Ending::Failed,
            };
            all.push((conversation, ending));
        }
        Ok(all)
    }

    pub fn events(&self, conversation: ConversationId) -> Result<Vec<Event>, Error> {
        let mut select = self
            .db
            .prepare_cached("SELECT n, body FROM event WHERE conversation = ? ORDER BY n")?;
        let mut rows = select.query([conversation.0.as_bytes()])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let place = Seal::place("event", conversation.0.as_bytes(), row.get(0)?);
            all.push(self.seal.open(
                &place,
                row.get_ref(1)?.as_blob().map_err(|_| Error::Damaged)?,
            )?);
        }
        Ok(all)
    }

    /// The answers being written, each with how many bytes of its text are here.
    pub fn answers(&self) -> Result<Vec<(ConversationId, MessageId, u64)>, Error> {
        let mut select = self.db.prepare(
            "SELECT conversation, message, (SELECT COALESCE(MAX(until), 0) FROM piece
                 WHERE conversation = answer.conversation AND message = answer.message)
             FROM answer",
        )?;
        let all = select.query_map([], |row| {
            Ok((
                ConversationId(Uuid::from_bytes(row.get(0)?)),
                MessageId(Uuid::from_bytes(row.get(1)?)),
                row.get::<_, i64>(2)? as u64,
            ))
        })?;
        Ok(all.collect::<Result<_, _>>()?)
    }

    pub fn pieces(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<Vec<Piece>, Error> {
        let mut select = self.db.prepare_cached(
            "SELECT until, body FROM piece WHERE conversation = ? AND message = ? ORDER BY until",
        )?;
        let key = [*conversation.0.as_bytes(), *message.0.as_bytes()].concat();
        let mut rows = select.query([conversation.0.as_bytes(), message.0.as_bytes()])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let until: i64 = row.get(0)?;
            let place = Seal::place("piece", &key, until);
            let blob: Vec<u8> = row.get(1)?;
            let text: String = self.seal.open(&place, &blob)?;
            all.push(Piece {
                message,
                from: until as u64 - text.len() as u64,
                text,
            });
        }
        Ok(all)
    }

    /// What is said of a file that is kept here, and the conversation or field it is of.
    pub fn file(&self, id: FileId) -> Result<Option<(ConversationId, FileRef)>, Error> {
        let found: Option<([u8; 16], Vec<u8>)> = self
            .db
            .prepare_cached("SELECT conversation, meta FROM file WHERE id = ?")?
            .query_row([id.0.as_bytes()], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        found
            .map(|(conversation, meta)| {
                let place = Seal::place("file", id.0.as_bytes(), 0);
                let file = self.seal.open(&place, &meta)?;
                Ok((ConversationId(Uuid::from_bytes(conversation)), file))
            })
            .transpose()
    }

    /// The content of a file that is kept here.
    pub fn content(&self, id: FileId) -> Result<Option<Vec<u8>>, Error> {
        let sealed: Option<Vec<u8>> = self
            .db
            .prepare_cached("SELECT body FROM file WHERE id = ?")?
            .query_row([id.0.as_bytes()], |row| row.get(0))
            .optional()?;
        sealed
            .map(|sealed| {
                self.seal
                    .unseal(&Seal::place("body", id.0.as_bytes(), 0), &sealed)
            })
            .transpose()
    }

    /// The files in the field of a conversation, the nil one for a new conversation, in their order.
    pub fn attached(&self, field: Option<ConversationId>) -> Result<Vec<FileRef>, Error> {
        let field = field.map_or(Uuid::nil(), |id| id.0);
        let mut select = self.db.prepare_cached(
            "SELECT id, meta FROM file WHERE conversation = ? AND place IS NOT NULL ORDER BY place",
        )?;
        let mut rows = select.query([field.as_bytes()])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let id: [u8; 16] = row.get(0)?;
            let meta: Vec<u8> = row.get(1)?;
            all.push(self.seal.open(&Seal::place("file", &id, 0), &meta)?);
        }
        Ok(all)
    }

    pub fn drafts(&self) -> Result<Vec<Draft>, Error> {
        let mut select = self.db.prepare("SELECT conversation, body FROM draft")?;
        let mut rows = select.query([])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let id: [u8; 16] = row.get(0)?;
            let blob: Vec<u8> = row.get(1)?;
            let id = Uuid::from_bytes(id);
            all.push(Draft {
                conversation: (!id.is_nil()).then_some(ConversationId(id)),
                text: self
                    .seal
                    .open(&Seal::place("draft", id.as_bytes(), 0), &blob)?,
                files: Vec::new(),
            });
        }
        // A field may hold files and no words.
        let mut select = self
            .db
            .prepare("SELECT DISTINCT conversation FROM file WHERE place IS NOT NULL")?;
        let fields = select.query_map([], |row| row.get::<_, [u8; 16]>(0))?;
        for field in fields {
            let id = Uuid::from_bytes(field?);
            let conversation = (!id.is_nil()).then_some(ConversationId(id));
            let files = self.attached(conversation)?;
            match all.iter_mut().find(|d| d.conversation == conversation) {
                Some(draft) => draft.files = files,
                None => all.push(Draft {
                    conversation,
                    text: String::new(),
                    files,
                }),
            }
        }
        Ok(all)
    }

    /// In the order they were written.
    pub fn queue(&self) -> Result<Vec<Item>, Error> {
        let mut select = self
            .db
            .prepare("SELECT conversation, id, body, taken, refused FROM queue ORDER BY seq")?;
        let mut rows = select.query([])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let conversation: [u8; 16] = row.get(0)?;
            let id: [u8; 16] = row.get(1)?;
            let blob: Vec<u8> = row.get(2)?;
            let place = Seal::place("queue", &[conversation, id].concat(), 0);
            let queued: Queued<FromDevice> = self.seal.open(&place, &blob)?;
            let refused: Option<String> = row.get(4)?;
            all.push(Item {
                send: queued.send,
                at: queued.at,
                taken: row.get(3)?,
                refused: refused
                    .map(|why| serde_json::from_str(&why).map_err(|_| Error::Damaged))
                    .transpose()?,
            });
        }
        Ok(all)
    }
}

pub(crate) struct Writing<'a> {
    tx: Transaction<'a>,
    seal: &'a Seal,
}

impl Writing<'_> {
    fn run(&self, sql: &str, params: impl rusqlite::Params) -> Result<(), Error> {
        self.tx.prepare_cached(sql)?.execute(params)?;
        Ok(())
    }

    fn set_about(&self, name: &str, value: &impl Serialize) -> Result<(), Error> {
        let blob = self
            .seal
            .close(&Seal::place("about", name.as_bytes(), 0), value)?;
        self.run(
            "INSERT OR REPLACE INTO about (name, value) VALUES (?, ?)",
            params![name, blob],
        )
    }

    pub fn account(&self, account: AccountId) -> Result<(), Error> {
        self.set_about("account", &account)
    }

    pub fn team(&self, team: &Team) -> Result<(), Error> {
        self.set_about("team", team)
    }

    pub fn spaces(&self, spaces: &[Space]) -> Result<(), Error> {
        self.set_about("spaces", &spaces)
    }

    pub fn conversation(&self, summary: &Summary) -> Result<(), Error> {
        let id = summary.id.0.as_bytes();
        let blob = self
            .seal
            .close(&Seal::place("conversation", id, 0), summary)?;
        self.run(
            "INSERT INTO conversation (id, summary) VALUES (?, ?)
             ON CONFLICT (id) DO UPDATE SET summary = excluded.summary",
            params![id, blob],
        )
    }

    pub fn unread(&self, conversation: ConversationId, by: &str) -> Result<(), Error> {
        self.run(
            "UPDATE conversation SET unread = ? WHERE id = ?",
            params![by, conversation.0.as_bytes()],
        )
    }

    /// Erases what is held of a conversation, to read it again. The queue is looked after by the caller.
    pub fn empty(&self, conversation: ConversationId) -> Result<(), Error> {
        let id = [conversation.0.as_bytes()];
        self.run("DELETE FROM piece WHERE conversation = ?", id)?;
        self.run("DELETE FROM answer WHERE conversation = ?", id)?;
        self.run("DELETE FROM event WHERE conversation = ?", id)?;
        self.run("DELETE FROM asking WHERE conversation = ?", id)?;
        self.run("DELETE FROM turn WHERE conversation = ?", id)?;
        self.run("UPDATE conversation SET unread = NULL WHERE id = ?", id)
    }

    /// The words of a draft. Its files are kept apart, see `keep_file`.
    pub fn draft(&self, draft: &Draft) -> Result<(), Error> {
        let id = draft.conversation.map_or(Uuid::nil(), |id| id.0);
        let id = id.as_bytes();
        if draft.text.is_empty() {
            return self.run("DELETE FROM draft WHERE conversation = ?", [id]);
        }
        let blob = self.seal.close(&Seal::place("draft", id, 0), &draft.text)?;
        self.run(
            "INSERT OR REPLACE INTO draft (conversation, body) VALUES (?, ?)",
            params![id, blob],
        )
    }

    pub fn comments(&self, conversation: ConversationId, text: &str) -> Result<(), Error> {
        let id = conversation.0.as_bytes();
        if text.is_empty() {
            return self.run("DELETE FROM comment WHERE conversation = ?", [id]);
        }
        let blob = self.seal.close(&Seal::place("comment", id, 0), &text)?;
        self.run(
            "INSERT OR REPLACE INTO comment (conversation, body) VALUES (?, ?)",
            params![id, blob],
        )
    }

    /// Keeps a file: in the field of a conversation after what is there, or as one that left or was opened.
    pub fn keep_file(
        &self,
        conversation: ConversationId,
        in_field: bool,
        file: &FileRef,
        content: &[u8],
    ) -> Result<(), Error> {
        let (id, talk) = (file.id.0.as_bytes(), conversation.0.as_bytes());
        let meta = self.seal.close(&Seal::place("file", id, 0), file)?;
        let body = self.seal.seal(&Seal::place("body", id, 0), content)?;
        self.run(
            "INSERT OR REPLACE INTO file (id, conversation, place, meta, body) VALUES (?1, ?2,
                 CASE WHEN ?5 THEN (SELECT COALESCE(MAX(place), 0) + 1 FROM file WHERE conversation = ?2) END, ?3, ?4)",
            params![id, talk, meta, body, in_field],
        )
    }

    /// A file left its field for a message of `conversation`.
    pub fn sent(&self, file: FileId, conversation: ConversationId) -> Result<(), Error> {
        self.run(
            "UPDATE file SET conversation = ?, place = NULL WHERE id = ?",
            params![conversation.0.as_bytes(), file.0.as_bytes()],
        )
    }

    /// The files in one field go to another, after what is there.
    pub fn move_files(
        &self,
        from: Option<ConversationId>,
        to: Option<ConversationId>,
    ) -> Result<(), Error> {
        let [from, to] = [from, to].map(|field| field.map_or(Uuid::nil(), |id| id.0));
        self.run(
            "UPDATE file SET conversation = ?2,
                 place = place + (SELECT COALESCE(MAX(place), 0) FROM file WHERE conversation = ?2)
             WHERE conversation = ?1 AND place IS NOT NULL AND ?1 <> ?2",
            params![from.as_bytes(), to.as_bytes()],
        )
    }

    pub fn drop_file(&self, file: FileId) -> Result<(), Error> {
        self.run("DELETE FROM file WHERE id = ?", [file.0.as_bytes()])
    }

    /// The files of a conversation that left their fields, but the ones still wanted.
    pub fn drop_files(
        &self,
        conversation: ConversationId,
        in_field_too: bool,
        keep: &[FileId],
    ) -> Result<(), Error> {
        let mut select = self.tx.prepare_cached(
            "SELECT id FROM file WHERE conversation = ? AND (? OR place IS NULL)",
        )?;
        let ids = select.query_map(params![conversation.0.as_bytes(), in_field_too], |row| {
            row.get::<_, [u8; 16]>(0)
        })?;
        for id in ids.collect::<Result<Vec<_>, _>>()? {
            let id = FileId(Uuid::from_bytes(id));
            if !keep.contains(&id) {
                self.drop_file(id)?;
            }
        }
        Ok(())
    }

    /// Erases a conversation and what is held of it.
    pub fn forget(&self, conversation: ConversationId) -> Result<(), Error> {
        self.empty(conversation)?;
        self.comments(conversation, "")?;
        self.run(
            "DELETE FROM conversation WHERE id = ?",
            [conversation.0.as_bytes()],
        )
    }

    pub fn has_message(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<bool, Error> {
        Ok(self
            .tx
            .prepare_cached("SELECT 1 FROM event WHERE conversation = ? AND message = ?")?
            .exists([conversation.0.as_bytes(), message.0.as_bytes()])?)
    }

    pub fn event(&self, conversation: ConversationId, event: &Event) -> Result<(), Error> {
        let id = conversation.0.as_bytes();
        let blob = self.seal.close(&Seal::place("event", id, event.n), event)?;
        let message = match &event.what {
            What::Said { message, .. } | What::Began { message, .. } => Some(message.0.as_bytes()),
            _ => None,
        };
        match &event.what {
            What::Asked { request, .. } => self.run(
                "INSERT OR REPLACE INTO asking (conversation, request) VALUES (?, ?)",
                [id, request.0.as_bytes()],
            )?,
            What::Closed { request, .. } => self.run(
                "DELETE FROM asking WHERE conversation = ? AND request = ?",
                [id, request.0.as_bytes()],
            )?,
            What::Turn { ending, .. } => self.run(
                "INSERT OR REPLACE INTO turn (conversation, ending) VALUES (?, ?)",
                params![id, word(*ending)],
            )?,
            // There is work to do again.
            What::Pending { .. } => self.run("DELETE FROM turn WHERE conversation = ?", [id])?,
            _ => {}
        }
        self.run(
            "INSERT OR REPLACE INTO event (conversation, n, message, body) VALUES (?, ?, ?, ?)",
            params![id, event.n, message, blob],
        )
    }

    pub fn answer_began(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<(), Error> {
        self.run(
            "INSERT OR REPLACE INTO answer (conversation, message) VALUES (?, ?)",
            [conversation.0.as_bytes(), message.0.as_bytes()],
        )
    }

    pub fn answer_ended(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<(), Error> {
        let key = [conversation.0.as_bytes(), message.0.as_bytes()];
        self.run(
            "DELETE FROM piece WHERE conversation = ? AND message = ?",
            key,
        )?;
        self.run(
            "DELETE FROM answer WHERE conversation = ? AND message = ?",
            key,
        )
    }

    pub fn enqueue(&self, item: &Item) -> Result<(), Error> {
        let (conversation, id) = item.key();
        let (conversation, id) = (conversation.0.as_bytes(), id.as_bytes());
        let queued = Queued {
            at: item.at,
            send: &item.send,
        };
        let place = Seal::place("queue", &[*conversation, *id].concat(), 0);
        let blob = self.seal.close(&place, &queued)?;
        self.run(
            "INSERT INTO queue (conversation, id, body) VALUES (?, ?, ?)",
            params![conversation, id, blob],
        )
    }

    pub fn dequeue(&self, (conversation, id): (ConversationId, Uuid)) -> Result<(), Error> {
        self.run(
            "DELETE FROM queue WHERE conversation = ? AND id = ?",
            [conversation.0.as_bytes(), id.as_bytes()],
        )
    }

    pub fn taken(&self, (conversation, id): (ConversationId, Uuid), n: i64) -> Result<(), Error> {
        self.run(
            "UPDATE queue SET taken = ? WHERE conversation = ? AND id = ?",
            params![n, conversation.0.as_bytes(), id.as_bytes()],
        )
    }

    pub fn refused(
        &self,
        (conversation, id): (ConversationId, Uuid),
        why: Refusal,
    ) -> Result<(), Error> {
        let why = serde_json::to_string(&why).map_err(|_| Error::Damaged)?;
        self.run(
            "UPDATE queue SET refused = ? WHERE conversation = ? AND id = ?",
            params![why, conversation.0.as_bytes(), id.as_bytes()],
        )
    }
}
