//! The pages a person opens in their browser: an invitation, sign-in, adding a way to sign in, and the pages of the
//! terms and of privacy, whose texts are not written yet. They are pages, not a web client. Their look is the one of
//! the app, from the same tokens, and they load nothing from anywhere else.

use super::{Fail, ForAccount, is_challenge};
use crate::{
    App,
    words::{Language, Words},
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use serde::Deserialize;
use std::fmt::Write;
use vera_database::Invitation;
use vera_protocol::{APP_SCHEME, Role};

const TOKENS: &str = include_str!("../../../../packages/ui/src/tokens.css");
const STYLE: &str = include_str!("../../assets/page.css");
const SCRIPT: &str = include_str!("../../assets/page.js");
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
    WayAdded,
}

impl Said {
    fn text(self, words: &Words) -> &'static str {
        match self {
            Self::BackToApp => words.back_to_app,
            Self::NowSignIn => words.now_sign_in,
            Self::WayAdded => words.way_added,
        }
    }
}

/// The refusals a page can be told of, with what to do about each.
fn problems(words: &Words) -> [(&'static str, &'static str); 15] {
    [
        ("gone", words.gone),
        ("taken", words.taken),
        ("other_address", words.other_address),
        ("cancelled", words.cancelled),
        ("unsupported", words.unsupported),
        ("passkey_refused", words.passkey_refused),
        ("name_needed", words.name_needed),
        ("later", words.later),
        ("again", words.again),
        ("outside_unknown", words.outside_unknown),
        ("outside_unverified", words.outside_unverified),
        ("outside_elsewhere", words.outside_elsewhere),
        ("outside_already", words.outside_already),
        ("not_here", words.not_here),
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
         <script src=\"/assets/page.js\"></script>\n</head>\n<body>\n<main{data}>\n{main}\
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
    into.push_str("<section id=\"done\" hidden>\n");
    heading(into, words.done_title, Some(said.text(words)));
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
    // Logs what was ours.
    let _ = fail.into_response();
    notice(language, status, words.refused_title, detail, None)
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

/// The card says who pays, what the team sees and what stays private, before anything is accepted.
fn invited(words: &Words, invitation: &Invitation, outside: Option<&str>) -> (String, String) {
    let email = invitation.email.as_str();
    let (title, sub, lines) = match &invitation.team {
        Some(team) => {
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
            (
                words.invited_team.replace("{space}", &team.name),
                words
                    .invited_by
                    .replace("{by}", &team.by)
                    .replace("{email}", email),
                vec![
                    (people, Some(role)),
                    (
                        words.pays.replace("{space}", &team.name),
                        Some(words.pays_detail),
                    ),
                    (sees.into(), Some(words.stays_yours)),
                ],
            )
        }
        None => (
            words.invited_account.into(),
            words.invited_address.replace("{email}", email),
            vec![(words.own_space.into(), Some(words.own_space_detail))],
        ),
    };
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, &title, Some(&sub));
    main.push_str("<ul class=\"card\">\n");
    for (line, detail) in lines {
        add!(main, "<li>{}", escape(&line));
        if let Some(detail) = detail {
            add!(main, "<small>{}</small>", escape(detail));
        }
        main.push_str("</li>\n");
    }
    main.push_str("</ul>\n");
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
    if !invitation.known {
        add!(
            main,
            "<p class=\"fine\">{}</p>\n",
            escape(words.passkey_explained)
        );
    }
    main.push_str("</section>\n");
    outcomes(&mut main, words, Said::NowSignIn);
    (title, main)
}

#[derive(Deserialize)]
pub struct SignIn {
    challenge: Option<String>,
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
    let mut main = String::from("<section id=\"start\">\n");
    heading(&mut main, words.sign_in_title, Some(words.sign_in_detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "enter", true, words.with_passkey);
    if let Some(outside) = &app.outside {
        let text = words.continue_with.replace("{provider}", &outside.name);
        button(&mut main, "outside", false, &text);
    }
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words, Said::BackToApp);
    let data = attribute("challenge", &challenge);
    page(language, StatusCode::OK, words.sign_in_title, &data, &main)
}

#[derive(Deserialize)]
pub struct AccountPage {
    #[serde(default)]
    page: String,
}

/// Adding a way to sign in, on the page that a device asked for. The address of the account is on it: a link somebody
/// else sent would name an account that is not the reader's.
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
    let found = async {
        let Some(kept) = app.db.look("page", &query.page).await? else {
            return Ok(None);
        };
        let Ok(ForAccount { account }) = serde_json::from_str(&kept) else {
            return Ok(None);
        };
        app.db.account(account).await
    };
    let info = match found.await {
        Ok(Some(info)) => info,
        Ok(None) => return over(),
        Err(error) => return broken(language, error),
    };
    let mut main = String::from("<section id=\"start\">\n");
    let detail = words.account_detail.replace("{email}", &info.email);
    heading(&mut main, words.account_title, Some(&detail));
    main.push_str("<div class=\"actions\">\n");
    button(&mut main, "create", true, words.add_passkey);
    if let Some(outside) = &app.outside
        && !info.issuers.iter().any(|issuer| issuer == outside.issuer())
    {
        let text = words.join_outside.replace("{provider}", &outside.name);
        button(&mut main, "outside", false, &text);
    }
    main.push_str("</div>\n</section>\n");
    outcomes(&mut main, words, Said::WayAdded);
    let data = attribute("page", &query.page);
    page(language, StatusCode::OK, words.account_title, &data, &main)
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
        "instrument-sans-latin.woff2" => ("font/woff2", LATIN),
        "instrument-sans-latin-ext.woff2" => ("font/woff2", LATIN_EXT),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, kind)], body).into_response()
}
