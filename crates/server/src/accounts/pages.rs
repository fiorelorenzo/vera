//! The pages a person still opens in their browser: an invitation, which opens the app; the fingerprint, kept and used
//! there; coming back with a code; and the pages of the terms and of privacy, whose texts are not written yet. They are
//! pages, not a web client. Their look is the one of the app, from the same tokens, and they load nothing from anywhere
//! else.

use super::{Fail, ForDevice, is_challenge, is_token};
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
use serde::Deserialize;
use std::fmt::Write;
use std::net::IpAddr;
use vera_domain::person;
use vera_protocol::APP_SCHEME;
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

/// The refusals a page can be told of, with what to do about each.
fn problems(words: &Words) -> [(&'static str, &'static str); 11] {
    [
        ("gone", words.gone),
        ("cancelled", words.cancelled),
        ("unsupported", words.unsupported),
        ("passkey_refused", words.passkey_refused),
        ("passkey_unknown", words.passkey_unknown),
        ("later", words.later),
        ("again", words.again),
        ("already_here", words.already_here),
        ("not_here", words.not_here),
        ("wrong_code", words.wrong_code),
        ("fault", words.fault),
    ]
}

fn problem(words: &Words, code: &str) -> &'static str {
    problems(words)
        .iter()
        .find(|(known, _)| *known == code)
        .map_or(words.fault, |(_, text)| text)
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
fn outcomes(into: &mut String, words: &Words) {
    into.push_str("<section id=\"done\" hidden>\n");
    heading(into, words.done_title, Some(words.back_to_app));
    open_app(into, words, &format!("{APP_SCHEME}://signin"));
    into.push_str("</section>\n<p id=\"problem\" role=\"alert\" hidden></p>\n<ul hidden>\n");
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

/// A sign-in that could not go on: what happened and what to do.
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

/// The link of an invitation: it opens the app, where its person gets in with the invited address.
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
    let Some(invitation) = found.filter(|_| is_token(&token)) else {
        let status = StatusCode::GONE;
        return notice(language, status, words.gone_title, words.gone_detail, None);
    };
    let (title, by) = match &invitation.team {
        Some(team) => (
            words.invited_team.replace("{space}", &team.name),
            Some(words.invited_by.replace("{by}", &team.by)),
        ),
        None => (words.invited_account.into(), None),
    };
    let how = words.invited_how.replace("{email}", &invitation.email);
    let mut main = String::from("<section>\n");
    heading(&mut main, &title, by.as_deref());
    add!(main, "<p class=\"sub\">{}</p>\n", escape(&how));
    open_app(
        &mut main,
        words,
        &format!("{APP_SCHEME}://invite?token={token}"),
    );
    add!(
        main,
        "<p class=\"fine\">{}</p>\n</section>\n",
        escape(words.no_app)
    );
    page(language, StatusCode::OK, &title, "", &main)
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

/// Signing in with a fingerprint: the app opened the browser on it, and the window of the system asks at once.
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
    button(&mut main, "enter", true, words.use_finger);
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words);
    let mut data = attribute("challenge", &challenge);
    match &program {
        Some((back, _)) => data.push_str(&attribute("back", back.as_str())),
        None => data.push_str(&attribute("auto", "enter")),
    }
    page(language, StatusCode::OK, words.sign_in_title, &data, &main)
}

#[derive(Deserialize)]
pub struct FingerPage {
    #[serde(default)]
    page: String,
}

/// Where a device keeps its fingerprint: the app opened the browser on it, and the window of the system asks at once.
pub async fn finger(
    State(app): State<App>,
    Query(query): Query<FingerPage>,
    headers: HeaderMap,
) -> Response {
    let language = language(&headers);
    let words = language.words();
    let kept = match app.db.look("finger-page", &query.page).await {
        Ok(kept) => kept.filter(|_| is_token(&query.page)),
        Err(error) => return broken(language, error),
    };
    let account = kept.and_then(|kept| serde_json::from_str::<ForDevice>(&kept).ok());
    if account.is_none() {
        let status = StatusCode::GONE;
        return notice(language, status, words.refused_title, words.gone, None);
    }
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, words.finger_title, Some(words.finger_detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "create", true, words.use_finger);
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words);
    let mut data = attribute("page", &query.page);
    data.push_str(&attribute("auto", "create"));
    page(language, StatusCode::OK, words.finger_title, &data, &main)
}

#[derive(Deserialize)]
pub struct WayBack {
    challenge: Option<String>,
}

/// For whoever has no mailbox any more: a code kept on paper. With the leave of a code in this browser, it offers the
/// new fingerprint.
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
        button(&mut main, "back", true, words.use_finger);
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
        words.back_title
    };
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words);
    let data = challenge.map_or_else(String::new, |c| attribute("challenge", &c));
    page(language, StatusCode::OK, title, &data, &main)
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
