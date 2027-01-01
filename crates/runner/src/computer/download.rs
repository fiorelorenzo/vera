//! A large file brought from a server, going on where a cut left it.

use reqwest::{Client, StatusCode, Url, header, redirect};
use sha2::{Digest, Sha256};
use std::{io, path::Path, time::Duration};
use tokio::{io::AsyncWriteExt, time::timeout};

/// A server that sends nothing for this long is given up on.
const STALLED: Duration = Duration::from_secs(60);

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("it could not be downloaded from {0}: {1}")]
    Server(String, String),
    #[error("the download was cut: start again and it goes on from where it was")]
    Cut,
    #[error("the file at {0} is larger than it should be")]
    TooLarge(String),
    #[error("the download could not be written: {0}")]
    Write(#[from] io::Error),
}

/// `https`, or `http` towards this machine itself: what is fetched over anything else could be changed on the way.
fn safe(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => url.host_str().is_some_and(super::here),
        _ => false,
    }
}

fn near(url: &Url) -> bool {
    url.host_str().is_some_and(super::here)
}

/// A client that follows redirects, as a release host answers with one: never to an address that is not safe, and to
/// this machine only when `local` says the download began there.
fn client(local: bool) -> Client {
    let follow = redirect::Policy::custom(move |attempt| {
        let url = attempt.url();
        if attempt.previous().len() > 10 || !safe(url) || (near(url) && !local) {
            attempt.error("the server sent the download somewhere it may not come from")
        } else {
            attempt.follow()
        }
    });
    Client::builder()
        .redirect(follow)
        .connect_timeout(Duration::from_secs(20))
        .build()
        .expect("a client with the built-in certificates can always be made")
}

/// Writes what is at `url` into `part`, at most `largest` bytes of it, going on from what `part` holds already when the
/// server can. `progress` is told the bytes held and the whole size, when the server says it.
pub(super) async fn fetch(
    url: &str,
    part: &Path,
    largest: u64,
    progress: &mut (dyn FnMut(u64, Option<u64>) + Send),
) -> Result<(), Error> {
    let refused = |why: &dyn std::fmt::Display| Error::Server(url.to_owned(), why.to_string());
    let parsed = Url::parse(url).map_err(|e| refused(&e))?;
    if !safe(&parsed) {
        return Err(refused(&"only https is downloaded from"));
    }
    let mut held = match tokio::fs::metadata(part).await {
        Ok(found) => found.len(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error.into()),
    };
    let mut request = client(near(&parsed)).get(parsed);
    if held > 0 {
        request = request.header(header::RANGE, format!("bytes={held}-"));
    }
    let mut response = match timeout(STALLED, request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return Err(refused(&error.without_url())),
        Err(_) => return Err(Error::Cut),
    };
    let from = format!("bytes {held}-");
    let resumed = response.status() == StatusCode::PARTIAL_CONTENT
        && response
            .headers()
            .get(header::CONTENT_RANGE)
            .is_some_and(|range| range.as_bytes().starts_with(from.as_bytes()));
    match response.status() {
        // All of it is here already: whoever asked checks that it is the right file.
        StatusCode::RANGE_NOT_SATISFIABLE if held > 0 => return Ok(()),
        StatusCode::OK => held = 0,
        StatusCode::PARTIAL_CONTENT if resumed => {}
        status => return Err(refused(&format!("the server answered {status}"))),
    }
    let whole = response.content_length().map(|rest| held + rest);
    if whole.is_some_and(|whole| whole > largest) {
        return Err(Error::TooLarge(url.to_owned()));
    }
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(part)
        .await?;
    file.set_len(held).await?;
    loop {
        let chunk = match timeout(STALLED, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            // What came is kept, for the next try to go on from.
            Ok(Err(_)) | Err(_) => {
                file.flush().await?;
                return Err(Error::Cut);
            }
        };
        held += chunk.len() as u64;
        if held > largest {
            return Err(Error::TooLarge(url.to_owned()));
        }
        file.write_all(&chunk).await?;
        progress(held, whole);
    }
    file.flush().await?;
    if whole.is_some_and(|whole| held < whole) {
        return Err(Error::Cut);
    }
    Ok(())
}

/// The SHA-256 of a file, in hexadecimal.
pub(super) fn sha256(file: &Path) -> io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(file)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}
