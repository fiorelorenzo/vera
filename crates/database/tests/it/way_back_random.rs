//! Coming back, as a story told at random: the person and somebody who reads their mail, and may hold a copy of their
//! codes, each do what the real functions let them, in any order, at once too, with days passing. Whatever happens:
//!
//! 1. a way of before signs in, unless a code with its box, or the person's own removal, took it;
//! 2. once it has, nothing born while the account was held is left, of any kind an account has;
//! 3. what was there before is not lost or changed by whoever came in by mail;
//! 4. nobody is locked out for ever.
//!
//! `VERA_SEEDS` says how many stories; `ci` tells a few.

use crate::Fresh;
use sqlx::{AssertSqlSafe, Connection, PgConnection, types::Uuid};
use std::collections::BTreeSet;
use vera_database::{
    Connect, Connected, DueMail, End, Error, Join, Secret, SecretId, Times, Way, Which,
};
use vera_protocol::{AccountId, DeviceKind, Role, SessionId, SpaceId};
use vera_vault::{Keyring, Kind, Owner};

const KEY: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
/// What says when a row was born, for the kinds that are kept or removed by it: as `account_kinds` says.
type Born = (String, String, Option<String>, bool);

struct Dice(u64);

impl Dice {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }

    fn of<'a, T>(&mut self, list: &'a [T]) -> Option<&'a T> {
        (!list.is_empty()).then(|| &list[self.below(list.len())])
    }
}

/// What one of the two holds: passkeys they made, and codes they can type.
#[derive(Default, Clone)]
struct Hand {
    passkeys: Vec<Vec<u8>>,
    /// Issuers of outside accounts they joined.
    outside: Vec<String>,
    codes: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
enum Move {
    ByMail,
    ByCode { every_other: bool },
    SignIn,
    Add(usize),
    Meddle(usize),
    SignInOutside,
    Invited,
    NotMe,
    Days(i64),
}

impl Move {
    fn roll(dice: &mut Dice) -> Self {
        match dice.below(23) {
            0..=3 => Self::ByMail,
            4..=5 => Self::ByCode { every_other: false },
            6 => Self::ByCode { every_other: true },
            7..=9 => Self::SignIn,
            10..=14 => Self::Add(dice.below(11)),
            15..=16 => Self::Meddle(dice.below(5)),
            17 => Self::NotMe,
            18..=19 => Self::SignInOutside,
            20 => Self::Invited,
            _ => Self::Days([1, 2, 3, 8][dice.below(4)]),
        }
    }
}

struct Story<'a> {
    t: &'a Fresh,
    keys: &'a Keyring,
    account: AccountId,
    email: String,
    team: SpaceId,
    kinds: &'a [Born],
    /// The passkey the person had from the start, which nothing but a removal on purpose may take.
    first: Vec<u8>,
    first_taken: bool,
    /// The codes that are good: of the last ones made, those not spent.
    good: BTreeSet<String>,
    /// Somebody else, whose team invites the person.
    other: AccountId,
    other_team: SpaceId,
}

/// An error a person is told, and no fault: held, waiting, or a rule of the database about what is there already.
fn told<T>(result: Result<T, Error>) -> Option<T> {
    match result {
        Ok(done) => Some(done),
        Err(
            Error::Held | Error::CodesWait | Error::CodeGuard | Error::Conflict(_) | Error::No(_),
        ) => None,
        Err(error) => panic!("a fault: {error:?}"),
    }
}

fn id() -> Vec<u8> {
    Uuid::new_v4().as_bytes().to_vec()
}

impl Story<'_> {
    async fn admin(&self) -> PgConnection {
        PgConnection::connect_with(&self.t.place).await.unwrap()
    }

    async fn held(&self, db: &mut PgConnection) -> Option<i64> {
        sqlx::query_scalar(
            "select case when held_until > now() then (extract(epoch from held_ways_since) * 1000000)::bigint end
             from account where id = $1",
        )
        .bind(self.account.0)
        .fetch_one(db)
        .await
        .unwrap()
    }

    /// What there is of every kind that has a birth, born since `since`.
    async fn born_since(&self, db: &mut PgConnection, since: i64, but: &[u8]) -> Vec<String> {
        let mut left = Vec::new();
        for (kind, by, born, always) in self.kinds {
            let when = match born {
                _ if *always => String::new(),
                Some(born) => format!("and {born} >= to_timestamp($2::bigint / 1000000.0)"),
                None => continue,
            };
            let spare = if kind == "passkey" {
                "and id <> $3"
            } else {
                ""
            };
            let query = format!("select count(*) from {kind} where {by} = $1 {when} {spare}");
            let mut counting = sqlx::query_scalar(AssertSqlSafe(query)).bind(self.account.0);
            if !when.is_empty() || !spare.is_empty() {
                counting = counting.bind(since);
            }
            if !spare.is_empty() {
                counting = counting.bind(but);
            }
            let n: i64 = counting.fetch_one(&mut *db).await.unwrap();
            if n > 0 {
                left.push(format!("{n} of {kind} by {by}"));
            }
        }
        left
    }

    /// Everything of before that whoever came in by mail must not lose or change, as lines.
    async fn of_before(&self, db: &mut PgConnection, since: i64) -> BTreeSet<String> {
        let lines: Vec<String> = sqlx::query_scalar(
            "select 'passkey ' || encode(id, 'hex') from passkey
                 where account_id = $1 and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'identity ' || issuer from identity
                 where account_id = $1 and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'code ' || encode(code, 'hex') from recovery_code
                 where account_id = $1 and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'secret ' || id || ' ' || md5(sealed) from secret
                 where (account_id = $1 or added_by = $1) and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'agent ' || id from agent
                 where account_id = $1 and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'yes ' || space_id from plan_yes
                 where account_id = $1 and made_at < to_timestamp($2::bigint / 1000000.0)
             union all select 'member ' || space_id || ' ' || role from membership where account_id = $1",
        )
        .bind(self.account.0)
        .bind(since)
        .fetch_all(db)
        .await
        .unwrap();
        lines.into_iter().collect()
    }

    async fn memberships(&self, db: &mut PgConnection) -> i64 {
        sqlx::query_scalar("select count(*) from membership where account_id = $1")
            .bind(self.account.0)
            .fetch_one(db)
            .await
            .unwrap()
    }

    /// Every moment kept anywhere moves back, as if that long had passed.
    async fn days(&self, days: i64) {
        // `days` is a number of ours: a block takes no parameters.
        let query = format!(
            "do $$ declare c record; begin
                 for c in select table_name, column_name from information_schema.columns
                     where table_schema = 'public' and data_type = 'timestamp with time zone'
                         and table_name <> 'secret_use' loop
                     execute format('update %I set %I = %I - make_interval(days => {days})',
                         c.table_name, c.column_name, c.column_name);
                 end loop;
             end $$"
        );
        let mut db = self.admin().await;
        sqlx::raw_sql(AssertSqlSafe(query))
            .execute(&mut db)
            .await
            .unwrap();
    }

    async fn sql(&self, query: &str) {
        let mut db = self.admin().await;
        sqlx::query(AssertSqlSafe(query.to_owned()))
            .bind(self.account.0)
            .execute(&mut db)
            .await
            .unwrap();
    }

    /// The mails due of this account: warnings are reported sent, and the link is given back.
    async fn mails(&self) -> Option<String> {
        let mut link = None;
        for due in self.t.db.mails_due().await.unwrap() {
            if due.account != self.account {
                continue;
            }
            match due.mail {
                DueMail::Warning { .. } => self.t.db.warned(self.account).await.unwrap(),
                DueMail::Link { link: sent, .. } => link = Some(sent),
                DueMail::GivenUp => {}
            }
        }
        link
    }

    /// A whole return by mail: asked, warned, the day over, the link used.
    async fn by_mail(&self, hand: &mut Hand) -> bool {
        let asked = self
            .t
            .db
            .ask_back(&self.email, "203.0.113.7", None)
            .await
            .unwrap();
        if !asked {
            return false;
        }
        self.mails().await;
        self.sql(
            "update way_back set ready_at = now() where account_id = $1 and ready_at is not null",
        )
        .await;
        let Some(link) = self.mails().await else {
            return false;
        };
        let new = id();
        if told(self.t.db.come_back(&link, &new, "k").await).is_none() {
            return false;
        }
        hand.passkeys.push(new);
        true
    }

    /// A code typed and its passkey made. What it did besides.
    async fn by_code(
        &mut self,
        hand: &mut Hand,
        code: &str,
        every_other: bool,
        trail: &str,
        // Somebody signing in at the same moment may remove the leave: the code stays good, and is typed again.
        at_once: bool,
    ) -> Option<(Vec<u8>, Option<End>)> {
        let good = self.good.contains(code);
        let checked = self.t.db.check_code(&self.email, code).await.unwrap();
        assert_eq!(
            checked.is_some(),
            good,
            "a code of {} refused or taken\n{trail}",
            if good { "the good ones" } else { "no use" }
        );
        let (_, leave) = checked?;
        let leave = self.t.db.keep("newway", &leave, None).await.unwrap();
        let new = id();
        let made = self
            .t
            .db
            .passkey_after_code(&leave, &new, "k", every_other)
            .await;
        let (_, end) = match made {
            Ok(made) => made,
            Err(Error::No(_)) if at_once => return None,
            Err(error) => panic!("a good code was refused: {error:?}\n{trail}"),
        };
        self.good.remove(code);
        hand.passkeys.push(new.clone());
        Some((new, end))
    }

    /// One of the ways in hand that the account still has, as what proves the person is there.
    async fn way(&self, hand: &Hand, dice: &mut Dice) -> Option<Vec<u8>> {
        let mut known = Vec::new();
        for key in &hand.passkeys {
            if self
                .t
                .db
                .passkey(self.account, key)
                .await
                .unwrap()
                .is_some()
            {
                known.push(key.clone());
            }
        }
        dice.of(&known).cloned()
    }

    /// Whether the few days after a code hold this way back.
    async fn newer_than_code(&self, key: &[u8]) -> bool {
        sqlx::query_scalar(
            "select coalesce(a.code_guard_until > now() and p.made_at >= a.code_guard_since, false)
             from account a join passkey p on p.account_id = a.id where a.id = $1 and p.id = $2",
        )
        .bind(self.account.0)
        .bind(key)
        .fetch_optional(&mut self.admin().await)
        .await
        .unwrap()
        .unwrap_or(false)
    }

    /// A device signed in with one of the passkeys in hand that the account still has.
    async fn session(&self, hand: &Hand, dice: &mut Dice) -> Option<SessionId> {
        self.way(hand, dice).await?;
        let opened = self
            .t
            .db
            .open_session(self.account, "Dispositivo", DeviceKind::Desktop)
            .await;
        Some(opened.unwrap().0)
    }

    async fn secret(&self, owner: Owner, kind: Kind) -> SecretId {
        let secret = Secret {
            id: SecretId(Uuid::new_v4()),
            owner,
            kind,
            name: "Posta".into(),
        };
        self.t
            .db
            .add_secret(self.keys, self.account, &secret, b"chiave")
            .await
            .unwrap();
        secret.id
    }

    /// One more of one of the kinds of thing an account has.
    async fn add(&mut self, what: usize, hand: &mut Hand, dice: &mut Dice) {
        let Some(session) = self.session(hand, dice).await else {
            return;
        };
        let t = self.t;
        let db = &t.db;
        let me = self.account;
        match what {
            0 => {
                let (code, secret) = db
                    .ask_to_join("studio", None, None, "203.0.113.7")
                    .await
                    .unwrap();
                let asking = db.look_join(&code).await.unwrap().unwrap();
                db.approve(session, asking.request).await.unwrap();
                assert!(matches!(
                    db.joined(&secret).await.unwrap(),
                    Join::In { .. } | Join::Gone
                ));
                let mut admin = self.admin().await;
                sqlx::query(
                    "insert into computer (id, account_id, name, token) values ($1, $2, 'studio', $3)",
                )
                .bind(Uuid::new_v4())
                .bind(me.0)
                .bind(Uuid::new_v4().as_bytes().repeat(2))
                .execute(&mut admin)
                .await
                .ok();
            }
            1 => {
                let proof = db.keep("proof", "{}", None).await.unwrap();
                let new = id();
                let way = Way::Passkey { id: &new, key: "k" };
                db.add_way(me, way, &proof).await.unwrap();
                hand.passkeys.push(new);
            }
            2 => {
                let proof = db.keep("proof", "{}", None).await.unwrap();
                let subject = Uuid::new_v4().to_string();
                let way = Way::Outside {
                    issuer: &format!("https://{subject}.example.com"),
                    subject: &subject,
                };
                if told(db.add_way(me, way, &proof).await).is_some() {
                    hand.outside.push(format!("https://{subject}.example.com"));
                }
            }
            3 => {
                let Some(by) = self.way(hand, dice).await else {
                    return;
                };
                let newer = self.newer_than_code(&by).await;
                let proof = db.keep("proof", "{}", None).await.unwrap();
                if let Some(codes) = told(db.new_codes(me, &proof, Which::Passkey(&by)).await) {
                    assert!(!newer, "new codes by a way born with a code just used");
                    self.good = codes.iter().cloned().collect();
                    hand.codes = codes;
                }
            }
            4 => {
                self.secret(Owner::Person(me), Kind::Key).await;
            }
            5 => {
                self.secret(Owner::Space(self.team), Kind::Token).await;
            }
            6 => {
                let connect = Connect {
                    provider: "anthropic",
                    way: "anthropic",
                    connected: Connected::Key,
                    who: Some("luca"),
                    times: Times {
                        renew_at: None,
                        ends_at: None,
                    },
                    replaces: None,
                };
                told(db.connect_provider(self.keys, me, connect, b"k").await);
            }
            7 => {
                let email = format!("{}@example.com", Uuid::new_v4().simple());
                told(db.invite(me, self.team, &email, Role::Member).await);
            }
            8 => {
                told(db.accept_plan(me, self.team).await);
            }
            9 => {
                db.add_agent(me, "Elia", None, None).await.unwrap();
            }
            _ => {
                db.accept_risk(me, "anthropic", "words").await.unwrap();
            }
        }
    }

    /// Takes something away or changes it, as whoever is signed in may try.
    async fn meddle(&mut self, what: usize, hand: &Hand, dice: &mut Dice) {
        if self.session(hand, dice).await.is_none() {
            return;
        }
        let held = self.held(&mut self.admin().await).await;
        let Some(by) = self.way(hand, dice).await else {
            return;
        };
        let newer = self.newer_than_code(&by).await;
        let first_newer = self.newer_than_code(&self.first).await;
        let t = self.t;
        let db = &t.db;
        let me = self.account;
        let mut admin = self.admin().await;
        let secrets: Vec<Uuid> =
            sqlx::query_scalar("select id from secret where account_id = $1 order by made_at")
                .bind(me.0)
                .fetch_all(&mut admin)
                .await
                .unwrap();
        match what {
            0 => {
                if let Some(id) = dice.of(&secrets) {
                    told(db.remove_secret(me, SecretId(*id)).await);
                }
            }
            1 => {
                if let Some(id) = dice.of(&secrets) {
                    told(
                        db.change_secret(self.keys, me, SecretId(*id), b"altra")
                            .await,
                    );
                }
            }
            2 => {
                let proof = db.keep("proof", "{}", None).await.unwrap();
                let removed = db.remove_way(
                    me,
                    Which::Passkey(&self.first),
                    None,
                    &proof,
                    Which::Passkey(&by),
                );
                if told(removed.await).is_some() {
                    assert!(
                        !newer || first_newer,
                        "a way of before removed by one born with a code"
                    );
                    // On purpose: by the person, or once nothing held the account any more.
                    assert_eq!(held, None, "a way of before was removed while held");
                    self.first_taken = true;
                }
            }
            3 => {
                told(db.withdraw_plan(me, self.team).await);
            }
            _ => {
                if let Some(id) = dice.of(&secrets) {
                    told(db.use_secret(self.keys, me, SecretId(*id)).await);
                }
            }
        }
    }
}

/// Invariant 1, and then 2: the passkey in hand signs in, and if the account was held by a mail since after it was
/// made, nothing born in the hold is left.
async fn sign_in(story: &Story<'_>, key: &[u8], trail: &str) {
    let mut db = story.admin().await;
    let since = story.held(&mut db).await;
    let removed = story
        .t
        .db
        .signed_in_with_passkey(story.account, key)
        .await
        .unwrap_or_else(|error| panic!("a way did not get in: {error:?}\n{trail}"));
    if removed.is_some() {
        let since = since.expect("released an account that was not held");
        let left = story.born_since(&mut db, since, b"").await;
        assert!(
            left.is_empty(),
            "left after a way of before: {left:?}\n{trail}"
        );
        assert_eq!(story.held(&mut db).await, None, "{trail}");
    }
}

async fn tell(story: &mut Story<'_>, seed: u64) {
    let mut dice = Dice(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
    let mut hands = [Hand::default(), Hand::default()];
    let first = story.first.clone();
    hands[0].passkeys.push(first);
    let proof = story.t.db.keep("proof", "{}", None).await.unwrap();
    hands[0].codes = story
        .t
        .db
        .new_codes(story.account, &proof, Which::Passkey(&story.first))
        .await
        .unwrap();
    story.good = hands[0].codes.iter().cloned().collect();
    // The sheet is found, or it is not.
    if dice.below(3) == 0 {
        hands[1].codes = hands[0].codes.clone();
    }
    story.secret(Owner::Person(story.account), Kind::Key).await;
    let mut trail = format!("seed {seed}");
    let mut db = story.admin().await;
    for _ in 0..24 {
        let who = dice.below(2);
        let moved = Move::roll(&mut dice);
        trail.push_str(&format!("\n  {who} {moved:?}"));
        let since = story.held(&mut db).await;
        let before = match since {
            Some(since) => Some(story.of_before(&mut db, since).await),
            None => None,
        };
        let members = story.memberships(&mut db).await;
        // Whether a code took ways of before away on purpose.
        let mut stripped = false;
        // Whether whoever moved holds only what was born in the hold: what is of before is safe from them.
        let mut newcomer = since.is_some();
        match moved {
            Move::ByMail => {
                story.by_mail(&mut hands[who]).await;
            }
            Move::ByCode { every_other } => {
                if let Some(code) = dice.of(&hands[who].codes).cloned()
                    && let Some((new, end)) = story
                        .by_code(&mut hands[who], &code, every_other, &trail, false)
                        .await
                {
                    // A code of before is a way of before.
                    newcomer = false;
                    stripped = matches!(end, Some(End::Stripped(_)));
                    // The box takes every way but the new one, whoever ticked it.
                    story.first_taken |= stripped;
                    if let (Some(End::Released(_)), Some(since)) = (&end, since) {
                        let left = story.born_since(&mut db, since, &new).await;
                        assert!(left.is_empty(), "left after a code: {left:?}\n{trail}");
                    }
                }
            }
            Move::SignInOutside => {
                if let Some(issuer) = dice.of(&hands[who].outside).cloned()
                    && let Some(of_before) = sqlx::query_scalar::<_, bool>(
                        "select made_at < to_timestamp($3::bigint / 1000000.0) from identity
                         where account_id = $1 and issuer = $2",
                    )
                    .bind(story.account.0)
                    .bind(&issuer)
                    .bind(since.unwrap_or(0))
                    .fetch_optional(&mut db)
                    .await
                    .unwrap()
                {
                    newcomer &= !of_before;
                    let removed = story
                        .t
                        .db
                        .signed_in_with_outside(story.account, &issuer)
                        .await
                        .unwrap_or_else(|error| panic!("a way did not get in: {error:?}\n{trail}"));
                    if let (Some(_), Some(since)) = (removed, since) {
                        let left = story.born_since(&mut db, since, b"").await;
                        assert!(
                            left.is_empty(),
                            "left after an outside account: {left:?}\n{trail}"
                        );
                    }
                }
            }
            Move::Invited => {
                if story.session(&hands[who], &mut dice).await.is_some() {
                    let (_, token) = told(
                        story
                            .t
                            .db
                            .invite(story.other, story.other_team, &story.email, Role::Member)
                            .await,
                    )
                    .expect("somebody else invites");
                    let accepted = story.t.db.accept(&token, story.account).await;
                    if since.is_some() {
                        assert!(
                            matches!(accepted, Err(Error::Held)),
                            "accepted while held: {accepted:?}\n{trail}"
                        );
                    } else {
                        told(accepted);
                    }
                }
            }
            Move::SignIn => {
                if let Some(key) = dice.of(&hands[who].passkeys).cloned()
                    && story
                        .t
                        .db
                        .passkey(story.account, &key)
                        .await
                        .unwrap()
                        .is_some()
                {
                    let mut of_before = false;
                    if let Some(since) = since {
                        of_before = sqlx::query_scalar(
                            "select made_at < to_timestamp($2::bigint / 1000000.0) from passkey where id = $1",
                        )
                        .bind(&key)
                        .bind(since)
                        .fetch_one(&mut db)
                        .await
                        .unwrap();
                    }
                    newcomer &= !of_before;
                    sign_in(story, &key, &trail).await;
                }
            }
            Move::Add(what) => {
                story.add(what, &mut hands[who], &mut dice).await;
            }
            Move::Meddle(what) => {
                story.meddle(what, &hands[who], &mut dice).await;
            }
            Move::NotMe => {
                story.t.db.stop_from_device(story.account).await.unwrap();
            }
            Move::Days(days) => {
                story.days(days).await;
                continue;
            }
        }
        // Invariant 3.
        if newcomer
            && !stripped
            && let (Some(since), Some(before)) = (since, before)
        {
            let now = story.of_before(&mut db, since).await;
            let lost: Vec<_> = before.difference(&now).collect();
            // A code typed is spent; that one is still there, and listed by what it is.
            assert!(
                lost.is_empty(),
                "of before, lost or changed: {lost:?}\n{trail}"
            );
        }
        // No membership appears during a hold.
        if since.is_some() && story.held(&mut db).await.is_some() {
            let now = story.memberships(&mut db).await;
            assert!(
                now <= members,
                "a membership appeared during a hold\n{trail}"
            );
        }
        // Both at once: nothing of it may be a fault, and what follows holds all the same.
        if dice.below(6) == 0 {
            let other = dice.below(2);
            let (a, b) = (hands[0].clone(), hands[1].clone());
            let mut mine = [a, b];
            let [left, right] = &mut mine;
            let key = left.passkeys.first().cloned();
            let code = right.codes.first().cloned();
            trail.push_str(&format!("\n  at once: sign in, and {other}"));
            let (t, account) = (story.t, story.account);
            let signing = async {
                if let Some(key) = &key
                    && t.db.passkey(account, key).await.unwrap().is_some()
                {
                    told(t.db.signed_in_with_passkey(account, key).await);
                }
            };
            let meanwhile = async {
                if other == 0 {
                    story.by_mail(right).await;
                } else if let Some(code) = code.clone() {
                    let every_other = dice.below(2) == 0;
                    story.by_code(right, &code, every_other, &trail, true).await;
                }
            };
            tokio::join!(signing, meanwhile);
            hands[1] = mine[1].clone();
            if other == 1 && !hands[1].passkeys.is_empty() {
                // It may have removed every other way.
                if story
                    .t
                    .db
                    .passkey(story.account, &story.first)
                    .await
                    .unwrap()
                    .is_none()
                {
                    story.first_taken = true;
                }
            }
        }
        // Invariant 1.
        if !story.first_taken {
            let there = story
                .t
                .db
                .passkey(story.account, &story.first)
                .await
                .unwrap();
            assert!(
                there.is_some(),
                "the person's first passkey is gone\n{trail}"
            );
        }
    }
    if !story.first_taken {
        sign_in(story, &story.first.clone(), &trail).await;
        assert_eq!(story.held(&mut db).await, None, "{trail}");
    }
    // Invariant 4: after a while, a mail brings anybody who has it back in.
    story.days(30).await;
    let mut anybody = Hand::default();
    assert!(story.by_mail(&mut anybody).await, "locked out\n{trail}");
    // Nothing of this story is left to be due in the next.
    story
        .sql("delete from way_back where account_id = $1")
        .await;
}

#[tokio::test]
async fn whatever_is_done_the_rules_of_coming_back_hold() {
    let seeds: u64 = std::env::var("VERA_SEEDS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(12);
    let from: u64 = std::env::var("VERA_SEEDS_FROM")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(0);
    let t = Fresh::new().await;
    let keys = Keyring::parse(KEY).unwrap();
    let mut db = PgConnection::connect_with(&t.place).await.unwrap();
    let kinds: Vec<Born> = sqlx::query_as("select * from account_kinds()")
        .fetch_all(&mut db)
        .await
        .unwrap();
    for seed in from..from + seeds {
        let email = format!("p{seed}@example.com");
        let (account, _) = t.db.open_account("Luca", &email).await.unwrap();
        let team = t.db.make_team(account, "Studio Nord").await.unwrap();
        let email_of_other = format!("s{seed}@example.com");
        let (other, _) = t.db.open_account("Sara", &email_of_other).await.unwrap();
        let other_team = t.db.make_team(other, "Officina Riva").await.unwrap();
        let first = id();
        sqlx::query(
            "insert into passkey (id, account_id, key, made_at) values ($1, $2, 'k', now() - interval '1 day')",
        )
        .bind(&first)
        .bind(account.0)
        .execute(&mut db)
        .await
        .unwrap();
        let mut story = Story {
            t: &t,
            keys: &keys,
            account,
            email,
            team,
            kinds: &kinds,
            first,
            first_taken: false,
            good: BTreeSet::new(),
            other,
            other_team,
        };
        tell(&mut story, seed).await;
    }
    t.end().await;
}

/// The list the removal works from has every table that names an account: a new one has to say what becomes of it.
#[tokio::test]
async fn every_kind_of_thing_an_account_has_is_on_the_list() {
    let t = Fresh::new().await;
    let mut db = PgConnection::connect_with(&t.place).await.unwrap();
    let missing: Vec<String> = sqlx::query_scalar(
        "select c.conrelid::regclass::text || '.' || a.attname
         from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
         where c.contype = 'f' and c.confrelid = 'account'::regclass
             and not exists (
                 select from account_kinds() k
                 where k.kind = c.conrelid::regclass::text and k.by_column = a.attname
             )",
    )
    .fetch_all(&mut db)
    .await
    .unwrap();
    assert!(missing.is_empty(), "say what becomes of: {missing:?}");
    t.end().await;
}
