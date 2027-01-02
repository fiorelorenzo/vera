//! The pages a person opens in their browser: an invitation, sign-in, adding a way to sign in, and the pages of the
//! terms and of privacy, whose texts are not written yet. They are pages, not a web client. Their look is the one of
//! the app, from the same tokens, and they load nothing from anywhere else.

use super::{Fail, is_challenge, is_token, owner, proven, waiting};
use crate::{
    App,
    config::{self, Public},
    words::{Language, Words},
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use serde::Deserialize;
use std::fmt::Write;
use std::net::IpAddr;
use vera_database::{AccountInfo, Invitation, Standing, Ways};
use vera_domain::person;
use vera_protocol::{APP_SCHEME, Role};
use webauthn_rs::prelude::Url;

const TOKENS: &str = include_str!("../../../../packages/ui/src/tokens.css");
const STYLE: &str = include_str!("../../assets/page.css");
const SCRIPT: &str = include_str!("../../assets/page.js");
const LOOKING: &str = include_str!("../../assets/greeter.js");
/// The one who greets, the same as in the app: drawn by `packages/ui/src/greeter.test.tsx`.
const GREETER: &str = include_str!("../../assets/greeter.svg");
const LATIN: &[u8] = include_bytes!(
    "../../../../third_party/instrument-sans/instrument-sans-latin-wght-normal.woff2"
);
const LATIN_EXT: &[u8] = include_bytes!(
    "../../../../third_party/instrument-sans/instrument-sans-latin-ext-wght-normal.woff2"
);

/// What a finished page says beside the button that opens the app.
#[derive(Debug, Clone, Copy)]
pub enum Said {
    BackToApp,
    NowSignIn,
    WaysChanged,
}

impl Said {
    fn text(self, words: &Words) -> &'static str {
        match self {
            Self::BackToApp => words.back_to_app,
            Self::NowSignIn => words.now_sign_in,
            Self::WaysChanged => words.ways_changed,
        }
    }
}

/// The refusals a page can be told of, with what to do about each.
fn problems(words: &Words) -> [(&'static str, &'static str); 26] {
    [
        ("gone", words.gone),
        ("taken", words.taken),
        ("other_address", words.other_address),
        ("cancelled", words.cancelled),
        ("unsupported", words.unsupported),
        ("passkey_refused", words.passkey_refused),
        ("passkey_unknown", words.passkey_unknown),
        ("name_needed", words.name_needed),
        ("later", words.later),
        ("again", words.again),
        ("outside_unknown", words.outside_unknown),
        ("outside_unverified", words.outside_unverified),
        ("outside_elsewhere", words.outside_elsewhere),
        ("outside_already", words.outside_already),
        ("passkey_only", words.passkey_only),
        ("not_proven", words.not_proven),
        ("not_this_account", words.not_this_account),
        ("last_way", words.last_way),
        ("already_here", words.already_here),
        ("not_here", words.not_here),
        ("wrong_code", words.wrong_code),
        ("held", words.held),
        ("over", words.over),
        ("codes_wait", words.codes_wait),
        ("code_guard", words.code_guard),
        ("fault", words.fault),
    ]
}

fn problem(words: &Words, code: &str) -> &'static str {
    match code {
        "outside_refused" => words.outside_refused,
        code => problems(words)
            .iter()
            .find(|(known, _)| *known == code)
            .map_or(words.fault, |(_, text)| text),
    }
}

/// The text as it is written in HTML, in an element or in a quoted attribute.
pub fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            c => escaped.push(c),
        }
    }
    escaped
}

pub fn language(headers: &HeaderMap) -> Language {
    let accepted = headers.get(header::ACCEPT_LANGUAGE);
    Language::of(accepted.and_then(|value| value.to_str().ok()))
}

/// Writing into a string cannot fail.
macro_rules! add {
    ($into:expr, $($what:tt)*) => {
        let _ = write!($into, $($what)*);
    };
}

/// A whole page. `main` is what the page is about, already HTML.
fn page(language: Language, status: StatusCode, title: &str, data: &str, main: &str) -> Response {
    let words = language.words();
    let html = format!(
        "<!doctype html>\n<html lang=\"{lang}\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta name=\"color-scheme\" content=\"light dark\">\n<title>{title} · Vera</title>\n\
         <link rel=\"icon\" href=\"data:,\">\n\
         <link rel=\"stylesheet\" href=\"/assets/tokens.css\">\n<link rel=\"stylesheet\" href=\"/assets/page.css\">\n\
         <script src=\"/assets/page.js\"></script>\n<script src=\"/assets/greeter.js\"></script>\n</head>\n<body>\n<main{data}>\n{GREETER}{main}\
         <noscript><p class=\"sub\">{script}</p></noscript>\n</main>\n\
         <footer><a href=\"/terms\">{terms}</a><a href=\"/privacy\">{privacy}</a></footer>\n</body>\n</html>\n",
        lang = language.code(),
        title = escape(title),
        script = escape(words.needs_script),
        terms = escape(words.terms),
        privacy = escape(words.privacy),
    );
    (status, Html(html)).into_response()
}

fn heading(into: &mut String, title: &str, sub: Option<&str>) {
    add!(into, "<h1 tabindex=\"-1\">{}</h1>\n", escape(title));
    if let Some(sub) = sub {
        add!(into, "<p class=\"sub\">{}</p>\n", escape(sub));
    }
}

fn open_app(into: &mut String, words: &Words, link: &str) {
    add!(
        into,
        "<a class=\"button main\" href=\"{}\">{}</a>\n",
        escape(link),
        escape(words.open_app)
    );
}

/// What the script of a page shows when it is done, and what went wrong until then.
fn outcomes(into: &mut String, words: &Words, said: Said) {
    // `signed` is said instead when the way into the app carries the sign-in with it.
    add!(
        into,
        "<section id=\"done\" data-signed=\"{}\" hidden>\n",
        escape(words.back_to_app)
    );
    heading(into, words.done_title, Some(said.text(words)));
    open_app(into, words, &format!("{APP_SCHEME}://signin"));
    into.push_str("</section>\n");
    released_section(into, words, &format!("{APP_SCHEME}://signin"), &[], true);
    into.push_str("<p id=\"problem\" role=\"alert\" hidden></p>\n<ul hidden>\n");
    for (code, text) in problems(words) {
        add!(into, "<li data-error=\"{code}\">{}</li>\n", escape(text));
    }
    into.push_str("</ul>\n");
}

fn button(into: &mut String, does: &str, main: bool, text: &str) {
    let class = if main { " class=\"main\"" } else { "" };
    add!(
        into,
        "<button type=\"button\" data-do=\"{does}\"{class}>{}</button>\n",
        escape(text)
    );
}

fn attribute(name: &str, value: &str) -> String {
    format!(" data-{name}=\"{}\"", escape(value))
}

/// A page that only says something, with a way on when there is one.
fn notice(
    language: Language,
    status: StatusCode,
    title: &str,
    detail: &str,
    link: Option<&str>,
) -> Response {
    let mut main = String::from("<section>\n");
    heading(&mut main, title, Some(detail));
    if let Some(link) = link {
        open_app(&mut main, language.words(), link);
    }
    main.push_str("</section>\n");
    page(language, status, title, "", &main)
}

/// What a way of before removed, and another passkey for whoever lost the one just made.
fn released_section(into: &mut String, words: &Words, link: &str, lines: &[String], hidden: bool) {
    let hidden = if hidden { " hidden" } else { "" };
    add!(into, "<section id=\"released\"{hidden}>\n");
    heading(into, words.released_title, Some(words.released));
    into.push_str("<ul class=\"card removed\">\n");
    for line in lines {
        add!(into, "<li>{}</li>\n", escape(line));
    }
    add!(
        into,
        "</ul>\n<p class=\"fine\">{}</p>\n<div class=\"actions\">\n",
        escape(words.released_again)
    );
    open_app(into, words, link);
    button(into, "again", false, words.add_passkey);
    into.push_str("</div>\n</section>\n");
}

/// The end of a sign-in outside that removed what was born while the account was held.
pub fn released(language: Language, go: &str, lines: &[String]) -> Response {
    let words = language.words();
    let mut main = String::new();
    released_section(&mut main, words, go, lines, false);
    // Where the new passkey says it is done, and what went wrong until then.
    outcomes(&mut main, words, Said::BackToApp);
    page(language, StatusCode::OK, words.released_title, "", &main)
}

/// The end of a sign-in that came back from outside.
pub fn done(language: Language, go: &str, said: Said) -> Response {
    let words = language.words();
    let mut main = String::from("<section>\n");
    heading(&mut main, words.done_title, Some(said.text(words)));
    open_app(&mut main, words, go);
    main.push_str("</section>\n");
    let data = attribute("go", go);
    page(language, StatusCode::OK, words.done_title, &data, &main)
}

/// A sign-in that came back from outside and could not go on: what happened and what to do.
pub fn failed(language: Language, fail: Fail) -> Response {
    let words = language.words();
    let detail = problem(words, fail.code);
    let status = fail.status;
    // Logs what was ours, and says beside the page why it was refused, for the log.
    let refused = fail.into_response();
    let mut page = notice(language, status, words.refused_title, detail, None);
    page.extensions_mut().extend(refused.extensions().clone());
    page
}

fn broken(language: Language, error: vera_database::Error) -> Response {
    tracing::error!("a page could not be made: {error}");
    let words = language.words();
    let status = StatusCode::SERVICE_UNAVAILABLE;
    notice(language, status, words.refused_title, words.fault, None)
}

pub async fn invitation(
    State(app): State<App>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let found = match app.db.invitation(&token).await {
        Ok(found) => found,
        Err(error) => return broken(language, error),
    };
    let Some(invitation) = found else {
        let status = StatusCode::GONE;
        return notice(language, status, words.gone_title, words.gone_detail, None);
    };
    let outside = app.outside.as_ref().map(|outside| outside.name.as_str());
    let (title, main) = invited(words, &invitation, outside);
    let data = attribute("invite", &token);
    page(language, StatusCode::OK, &title, &data, &main)
}

/// What the team sees and what stays private is one tap away, before anything is accepted.
fn invited(words: &Words, invitation: &Invitation, outside: Option<&str>) -> (String, String) {
    let email = invitation.email.as_str();
    let (title, sub) = match &invitation.team {
        Some(team) => (
            words.invited_team.replace("{space}", &team.name),
            words
                .invited_by
                .replace("{by}", &team.by)
                .replace("{email}", email),
        ),
        None => (
            words.invited_account.into(),
            words.invited_address.replace("{email}", email),
        ),
    };
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, &title, Some(&sub));
    let accept = if invitation.team.is_some() {
        words.join_space
    } else {
        words.create_account
    };
    if invitation.known {
        add!(main, "<p>{}</p>\n", escape(words.have_account));
    } else {
        add!(
            main,
            "<label class=\"field\">{}<input id=\"name\" autocomplete=\"name\" maxlength=\"100\"></label>\n",
            escape(words.your_name)
        );
    }
    if !invitation.known {
        add!(
            main,
            "<p class=\"fine\">{}</p>\n",
            escape(words.passkey_explained)
        );
    }
    main.push_str("<div class=\"actions\">\n");
    if invitation.known {
        button(&mut main, "enter", true, words.with_passkey);
    } else {
        button(&mut main, "create", true, accept);
    }
    if let Some(provider) = outside {
        let text = words.continue_with.replace("{provider}", provider);
        button(&mut main, "outside", false, &text);
    }
    main.push_str("</div>\n");
    if let Some(team) = &invitation.team {
        let people = match team.people {
            1 => words.one_person.into(),
            n => words.people.replace("{n}", &n.to_string()),
        };
        let role = match team.role {
            Role::Admin => words.as_admin,
            Role::Guest => words.as_guest,
            Role::Owner | Role::Member => words.as_member,
        };
        let sees = match team.role {
            Role::Guest => words.guest_sees,
            _ => words.team_sees,
        };
        add!(
            main,
            "<p class=\"fine\">{}</p>\n<details>\n<summary>{}</summary>\n<p>{} · {}</p>\n<p>{}</p>\n</details>\n",
            escape(words.stays_yours),
            escape(words.team_view),
            escape(&people),
            escape(role),
            escape(sees)
        );
    }
    main.push_str("</section>\n");
    outcomes(&mut main, words, Said::NowSignIn);
    (title, main)
}

#[derive(Deserialize)]
pub struct SignIn {
    challenge: Option<String>,
    back: Option<String>,
    /// What the program at `back` calls itself.
    name: Option<String>,
}

/// `back`, as it was understood, when a code may be sent there instead of to the app: a program on the same machine
/// as its person listens there (RFC 8252). Only on a server on loopback that was started for development, and only to
/// a loopback address written as a number, so that no name can be made to point elsewhere.
fn may_send_back(public: &Public, back: &str) -> Option<Url> {
    let url = Url::parse(back).ok()?;
    let host = url.host_str().unwrap_or_default();
    let number = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
        .is_ok_and(|address| address.is_loopback());
    let bare = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    let may = public.programs_sign_in && config::local(&public.url);
    (may && url.scheme() == "http" && number && bare && url.port().is_some()).then_some(url)
}

pub async fn sign_in(
    State(app): State<App>,
    Query(query): Query<SignIn>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let Some(challenge) = query.challenge.filter(|c| is_challenge(c)) else {
        let link = format!("{APP_SCHEME}://signin");
        let status = StatusCode::OK;
        return notice(
            language,
            status,
            words.start_title,
            words.start_detail,
            Some(&link),
        );
    };
    // A program that is not the app gets the sign-in only if the person is told so before they touch anything.
    let program = query.back.zip(query.name).and_then(|(back, name)| {
        may_send_back(&app.public, &back).zip(person::name(&name).map(str::to_owned))
    });
    let detail = match &program {
        Some((_, name)) => words.program_asks.replace("{name}", name),
        None => words.sign_in_detail.into(),
    };
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, words.sign_in_title, Some(&detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "enter", true, words.with_passkey);
    if let Some(outside) = &app.outside {
        let text = words.continue_with.replace("{provider}", &outside.name);
        button(&mut main, "outside", false, &text);
    }
    main.push_str("</div>\n");
    way_back_way(&mut main, words, Some(&challenge));
    main.push_str("</section>\n");
    outcomes(&mut main, words, Said::BackToApp);
    let mut data = attribute("challenge", &challenge);
    if let Some((back, _)) = &program {
        data.push_str(&attribute("back", back.as_str()));
    }
    let shown = page(language, StatusCode::OK, words.sign_in_title, &data, &main);
    // A program asks for its own code: only the app is waited for in the other tabs of this browser.
    match program {
        Some(_) => shown,
        None => ([waiting(&app.public, &challenge)], shown).into_response(),
    }
}

#[derive(Deserialize)]
pub struct AccountPage {
    #[serde(default)]
    page: String,
}

/// The ways of signing in to an account, on the page that a device asked for. Until somebody signs in to that account
/// here, it shows nothing of it and offers nothing but that.
pub async fn account(
    State(app): State<App>,
    Query(query): Query<AccountPage>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let over = || {
        let status = StatusCode::GONE;
        notice(
            language,
            status,
            words.page_over_title,
            words.page_over_detail,
            None,
        )
    };
    if !is_token(&query.page) {
        return over();
    }
    let Ok(of) = owner(&app, &query.page).await else {
        return over();
    };
    let outside = app.outside.as_ref().map(|outside| outside.name.as_str());
    let (title, mut main) = match proven(&app, &headers, &query.page).await {
        Ok(proof) => {
            let account = proof.account;
            let found = async {
                Ok((
                    app.db.account(account).await?,
                    app.db.ways(account).await?,
                    app.db.standing(account).await?,
                ))
            };
            let (info, ways, standing): (Option<AccountInfo>, Ways, Standing) = match found.await {
                Ok(found) => found,
                Err(error) => return broken(language, error),
            };
            let Some(info) = info else { return over() };
            let issuer = app.outside.as_ref().map(|outside| outside.issuer());
            (
                words.ways_title,
                signed(words, &info, &ways, &standing, issuer.zip(outside)),
            )
        }
        Err(_) => {
            // The outside button is for an account that has no passkey.
            let outside = match app.db.passkeys(of).await {
                Ok(passkeys) => outside.filter(|_| passkeys.is_empty()),
                Err(error) => return broken(language, error),
            };
            (words.confirm_title, unproven(words, outside))
        }
    };
    codes_shown(&mut main, words);
    outcomes(&mut main, words, Said::WaysChanged);
    let data = attribute("page", &query.page);
    page(language, StatusCode::OK, title, &data, &main)
}

/// Before anybody has signed in: no word of whose page it is.
fn unproven(words: &Words, outside: Option<&str>) -> String {
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, words.confirm_title, Some(words.confirm_detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "prove", true, words.with_passkey);
    if let Some(provider) = outside {
        let text = words.continue_with.replace("{provider}", provider);
        button(&mut main, "prove-outside", false, &text);
    }
    main.push_str("</div>\n");
    way_back_way(&mut main, words, None);
    main.push_str("</section>\n");
    main
}

/// One way of signing in, as its row shows it.
struct Way<'a> {
    name: &'a str,
    /// When it was added and, for a passkey, last used: already HTML.
    when: String,
    /// The attribute of its button that says which it is, and its value.
    which: (&'static str, String),
    /// It signs in here: a passkey, or an account of the provider now set up.
    usable: bool,
}

/// The ways, each with its button to remove it while there is another, and the buttons to add one. `outside` is the
/// provider of this server: its issuer and what it is called.
fn signed(
    words: &Words,
    info: &AccountInfo,
    ways: &Ways,
    standing: &Standing,
    outside: Option<(&str, &str)>,
) -> String {
    let on = |text: &str, at: i64| {
        escape(text).replace("{date}", &format!("<time data-at=\"{at}\"></time>"))
    };
    let passkeys = ways.passkeys.iter().map(|passkey| {
        let mut when = on(words.added_on, passkey.made_at);
        if let Some(used) = passkey.used_at {
            when.push_str(" · ");
            when.push_str(&on(words.used_on, used));
        }
        Way {
            name: words.passkey,
            when,
            which: ("passkey", BASE64_URL_SAFE_NO_PAD.encode(&passkey.id)),
            usable: true,
        }
    });
    let joined = ways.outside.iter().map(|(issuer, at)| Way {
        name: match outside {
            Some((ours, name)) if ours == issuer => name,
            _ => issuer,
        },
        when: on(words.joined_on, *at),
        which: ("issuer", issuer.clone()),
        usable: outside.is_some_and(|(ours, _)| ours == issuer),
    });
    let here = |issuer: &String| outside.is_some_and(|(ours, _)| ours == issuer);
    let usable = ways.passkeys.len() + ways.outside.iter().filter(|(i, _)| here(i)).count();

    let mut main = String::from("<section id=\"start\">\n");
    let detail = words.account_detail.replace("{email}", &info.email);
    heading(&mut main, words.ways_title, Some(&detail));
    main.push_str("<ul class=\"card ways\">\n");
    for (number, way) in passkeys.chain(joined).enumerate() {
        add!(
            main,
            "<li><div><span id=\"way-{number}\">{}</span><small>{}</small></div>",
            escape(way.name),
            way.when
        );
        // Removed, it has to leave another to sign in with.
        if usable > usize::from(way.usable) {
            add!(
                main,
                "<button type=\"button\" data-do=\"remove\" data-{}=\"{}\" aria-describedby=\"way-{number}\">{}</button>",
                way.which.0,
                escape(&way.which.1),
                escape(words.remove)
            );
        }
        main.push_str("</li>\n");
    }
    main.push_str("</ul>\n<div class=\"actions\">\n");
    button(&mut main, "create", true, words.add_passkey);
    if let Some((issuer, name)) = outside
        && !ways.outside.iter().any(|(joined, _)| joined == issuer)
    {
        let text = words.join_outside.replace("{provider}", name);
        button(&mut main, "outside", false, &text);
    }
    main.push_str("</div>\n");
    codes(&mut main, words, standing);
    main.push_str("</section>\n");
    main
}

fn way_back_way(main: &mut String, words: &Words, challenge: Option<&str>) {
    // Only a challenge made of what `is_challenge` takes reaches here.
    let query = challenge
        .map(|c| format!("?challenge={c}"))
        .unwrap_or_default();
    add!(
        main,
        "<a class=\"quiet\" href=\"/way-back{query}\">{}</a>\n",
        escape(words.lost_every_way)
    );
}

/// How many codes are left, the button that makes new ones, and the place where they are shown once.
fn codes(main: &mut String, words: &Words, standing: &Standing) {
    add!(main, "<h2>{}</h2>\n", escape(words.codes_title));
    let left = match standing.codes_left {
        Some(n) => words.codes_left.replace("{n}", &n.to_string()),
        None => words.codes_none.into(),
    };
    add!(
        main,
        "<p class=\"fine\">{} {} {}</p>\n<div class=\"actions\">\n",
        escape(&left),
        escape(words.codes_theft),
        escape(words.code_guard)
    );
    button(main, "codes", false, words.codes_make);
    main.push_str("</div>\n");
}

const COPY: &str = "M7 7h10v10H7zM3 13V3h10";
const SAVE: &str = "M10 3v10M6 9l4 4 4-4M4 17h12";
const PRINT: &str = "M6 7V3h8v4M6 14H3V7h14v7h-3M6 11h8v6H6z";

/// A button that is a drawing, with its name for a screen reader and in a small popover.
fn icon(into: &mut String, does: &str, path: &str, name: &str) {
    let name = escape(name);
    add!(
        into,
        "<button type=\"button\" class=\"icon\" data-do=\"{does}\" aria-label=\"{name}\" data-tip=\"{name}\">\
         <svg viewBox=\"0 0 20 20\" aria-hidden=\"true\"><path d=\"{path}\"/></svg></button>\n"
    );
}

/// The codes once they are made: filled by the script, never by the server's HTML.
fn codes_shown(into: &mut String, words: &Words) {
    into.push_str("<section id=\"codes\" hidden>\n");
    heading(into, words.codes_kept_title, Some(words.codes_kept_detail));
    add!(
        into,
        "<ol class=\"card codes\" data-file=\"{}\"></ol>\n<div class=\"actions\">\n",
        escape(words.codes_file)
    );
    into.push_str("<div class=\"icons\">\n");
    icon(into, "copy", COPY, words.codes_copy);
    icon(into, "save", SAVE, words.codes_save);
    icon(into, "print", PRINT, words.codes_print);
    into.push_str("</div>\n");
    add!(
        into,
        "<a class=\"button main\" href=\"{APP_SCHEME}://account\">{}</a>\n",
        escape(words.codes_done)
    );
    add!(
        into,
        "</div>\n<p class=\"fine\" role=\"status\" data-copied=\"{}\"></p>\n</section>\n",
        escape(words.codes_copied)
    );
}

#[derive(Deserialize)]
pub struct WayBack {
    challenge: Option<String>,
}

/// For whoever lost every way in: a code, or a mail and a day of waiting. With the leave of a code in this browser, it
/// offers the new passkey.
pub async fn way_back(
    State(app): State<App>,
    Query(query): Query<WayBack>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let challenge = query.challenge.filter(|c| is_challenge(c));
    let left = match super::back::left_to(&app, &headers).await {
        Ok(left) => left,
        Err(fail) => return failed(language, fail),
    };
    let mut main = String::from("<section id=\"start\">\n");
    let title = if left.is_some() {
        heading(
            &mut main,
            words.new_passkey_title,
            Some(words.new_passkey_detail),
        );
        main.push_str("<div class=\"actions\">\n");
        add!(
            main,
            "<label class=\"check\"><input id=\"only\" type=\"checkbox\">{}</label>\n",
            escape(words.remove_others)
        );
        button(&mut main, "back", true, words.add_passkey);
        main.push_str("</div>\n</section>\n");
        words.new_passkey_title
    } else {
        heading(&mut main, words.back_title, Some(words.back_detail));
        add!(
            main,
            "<label class=\"field\">{}<input id=\"email\" type=\"email\" autocomplete=\"email\" maxlength=\"254\"></label>\n\
             <label class=\"field\">{}<input id=\"code\" autocomplete=\"off\" autocapitalize=\"characters\" spellcheck=\"false\" maxlength=\"40\"></label>\n<div class=\"actions\">\n",
            escape(words.your_email),
            escape(words.your_code)
        );
        button(&mut main, "use-code", true, words.use_code);
        add!(
            main,
            "</div>\n<details>\n<summary>{}</summary>\n<p class=\"fine\">{}</p>\n<div class=\"actions\">\n",
            escape(words.back_with_mail),
            escape(words.back_with_mail_detail)
        );
        button(&mut main, "ask-mail", false, words.ask_mail);
        main.push_str("</div>\n</details>\n</section>\n<section id=\"asked\" hidden>\n");
        heading(&mut main, words.asked_title, Some(words.asked_detail));
        main.push_str("</section>\n");
        words.back_title
    };
    outcomes(&mut main, words, Said::BackToApp);
    let data = challenge.map_or_else(String::new, |c| attribute("challenge", &c));
    page(language, StatusCode::OK, title, &data, &main)
}

#[derive(Deserialize)]
pub struct Link {
    #[serde(default)]
    t: String,
}

fn link_over(language: Language) -> Response {
    let words = language.words();
    let status = StatusCode::GONE;
    notice(
        language,
        status,
        words.back_over_title,
        words.back_over_detail,
        None,
    )
}

/// The link of the mail that arrives after the wait.
pub async fn way_back_link(
    State(app): State<App>,
    Query(query): Query<Link>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let live = match app.db.link_account(&query.t).await {
        Ok(account) => account.is_some() && is_token(&query.t),
        Err(error) => return broken(language, error),
    };
    if !live {
        return link_over(language);
    }
    let mut main = String::from("<section id=\"start\">\n");
    heading(
        &mut main,
        words.new_passkey_title,
        Some(words.new_passkey_mail_detail),
    );
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "back", true, words.add_passkey);
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words, Said::NowSignIn);
    let data = attribute("link", &query.t);
    page(
        language,
        StatusCode::OK,
        words.new_passkey_title,
        &data,
        &main,
    )
}

/// "It was not me", from a mail: pressing the button stops the request, and only that does.
pub async fn way_back_stop(Query(query): Query<Link>, headers: HeaderMap) -> Response {
    let language = language(&headers);
    let words = language.words();
    if !is_token(&query.t) {
        return link_over(language);
    }
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, words.stop_title, Some(words.stop_detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "stop", true, words.stop_button);
    main.push_str("</div>\n</section>\n<section id=\"stopped\" hidden>\n");
    heading(&mut main, words.stopped_title, Some(words.stopped_detail));
    main.push_str("</section>\n");
    outcomes(&mut main, words, Said::BackToApp);
    let data = attribute("stop", &query.t);
    page(language, StatusCode::OK, words.stop_title, &data, &main)
}

fn unwritten(headers: &HeaderMap, title: fn(&Words) -> &'static str) -> Response {
    let language = language(headers);
    let words = language.words();
    notice(
        language,
        StatusCode::OK,
        title(words),
        words.not_written,
        None,
    )
}

pub async fn terms(headers: HeaderMap) -> Response {
    unwritten(&headers, |words| words.terms)
}

pub async fn privacy(headers: HeaderMap) -> Response {
    unwritten(&headers, |words| words.privacy)
}

pub async fn asset(Path(name): Path<String>) -> Response {
    let (kind, body): (&str, &[u8]) = match name.as_str() {
        "tokens.css" => ("text/css; charset=utf-8", TOKENS.as_bytes()),
        "page.css" => ("text/css; charset=utf-8", STYLE.as_bytes()),
        "page.js" => ("text/javascript; charset=utf-8", SCRIPT.as_bytes()),
        "greeter.js" => ("text/javascript; charset=utf-8", LOOKING.as_bytes()),
        "instrument-sans-latin.woff2" => ("font/woff2", LATIN),
        "instrument-sans-latin-ext.woff2" => ("font/woff2", LATIN_EXT),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, kind)], body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_goes_back_only_to_loopback_from_a_server_for_development_on_loopback() {
        let of = |url, programs_sign_in| Public {
            programs_sign_in,
            ..Public::of(url, Some(false)).unwrap_or_else(|e| panic!("{e}"))
        };
        let local = of("http://localhost:8740", true);
        let unswitched = of("http://localhost:8740", false);
        let public = of("https://vera.example.com", true);
        for yes in ["http://127.0.0.1:4711/a1", "http://[::1]:4711/a1"] {
            assert!(may_send_back(&local, yes).is_some(), "{yes}");
            assert!(may_send_back(&unswitched, yes).is_none(), "{yes}");
            assert!(may_send_back(&public, yes).is_none(), "{yes}");
        }
        // Read as a path of the page's own server by a browser: it gets what was understood.
        let bare = may_send_back(&local, "http:127.0.0.1:4711/a1");
        assert_eq!(
            bare.as_ref().map(Url::as_str),
            Some("http://127.0.0.1:4711/a1")
        );
        for no in [
            "http://localhost:4711/a1",
            "http://127.0.0.1/a1",
            "https://127.0.0.1:4711/a1",
            "http://192.168.1.2:4711/a1",
            "http://127.0.0.1.example.com:4711/a1",
            "http://127.0.0.1:4711@example.com/a1",
            "http://user@127.0.0.1:4711/a1",
            "http://127.0.0.1:4711/a1?x=1",
            "http://127.0.0.1:4711/a1#x",
            "com.example://x",
        ] {
            assert!(may_send_back(&local, no).is_none(), "{no}");
        }
    }
}
