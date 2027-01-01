//! For the tests of this module: a host of releases on this machine that can cut a download.

#![allow(clippy::unwrap_used)]

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

pub(super) fn scratch(name: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("vera-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&folder).unwrap();
    folder.canonicalize().unwrap()
}

#[derive(Default)]
struct Files {
    /// By path. Any other path is answered with `otherwise`.
    put: HashMap<String, Vec<u8>>,
    otherwise: Option<Vec<u8>>,
    /// Paths answered with a status of their own and this body.
    answers: HashMap<String, (&'static str, Vec<u8>)>,
    cut: Option<usize>,
    ranges: Vec<Option<String>>,
}

pub(super) struct Served {
    pub address: String,
    files: Arc<Mutex<Files>>,
}

impl Served {
    /// Answers every path with `file`.
    pub(super) async fn new(file: Vec<u8>) -> Self {
        let served = Self::empty().await;
        served.files.lock().unwrap().otherwise = Some(file);
        served
    }

    pub(super) async fn empty() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let files: Arc<Mutex<Files>> = Arc::default();
        let kept = files.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let files = kept.clone();
                tokio::spawn(async move {
                    let mut read = Vec::new();
                    while !read.windows(4).any(|w| w == b"\r\n\r\n") {
                        if stream.read_buf(&mut read).await.unwrap_or(0) == 0 {
                            return;
                        }
                    }
                    let head = String::from_utf8_lossy(&read).into_owned();
                    let path = head.split(' ').nth(1).unwrap_or_default().to_owned();
                    let range = head.lines().find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("range: ")
                            .map(str::to_owned)
                    });
                    let (status, extra, body, cut) = {
                        let mut files = files.lock().unwrap();
                        files.ranges.push(range.clone());
                        let answer = files.answers.get(&path).cloned();
                        let file = files.put.get(&path).or(files.otherwise.as_ref()).cloned();
                        let from = range.as_deref().and_then(|r| {
                            r.strip_prefix("bytes=")?
                                .strip_suffix('-')?
                                .parse::<usize>()
                                .ok()
                        });
                        match (file, from) {
                            _ if answer.is_some() => {
                                let (status, body) = answer.unwrap();
                                (status, String::new(), body, None)
                            }
                            (None, _) => ("404 Not Found", String::new(), Vec::new(), None),
                            (Some(file), Some(from)) if from >= file.len() => {
                                ("416 Range Not Satisfiable", String::new(), Vec::new(), None)
                            }
                            (Some(file), Some(from)) => (
                                "206 Partial Content",
                                format!(
                                    "content-range: bytes {from}-{}/{}\r\n",
                                    file.len() - 1,
                                    file.len()
                                ),
                                file[from..].to_vec(),
                                files.cut.take(),
                            ),
                            (Some(file), None) => ("200 OK", String::new(), file, files.cut.take()),
                        }
                    };
                    let head = format!(
                        "HTTP/1.1 {status}\r\n{extra}content-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    let sent = cut.unwrap_or(body.len()).min(body.len());
                    let _ = stream.write_all(&body[..sent]).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { address, files }
    }

    pub(super) fn put(&self, path: &str, file: Vec<u8>) {
        self.files.lock().unwrap().put.insert(path.to_owned(), file);
    }

    pub(super) fn answer(&self, path: &str, status: &'static str, body: &str) {
        let answer = (status, body.as_bytes().to_vec());
        self.files
            .lock()
            .unwrap()
            .answers
            .insert(path.to_owned(), answer);
    }

    /// The next answer stops after this many bytes of its body.
    pub(super) fn cut_after(&self, bytes: usize) {
        self.files.lock().unwrap().cut = Some(bytes);
    }

    /// The `Range` of every request so far.
    pub(super) fn ranges(&self) -> Vec<Option<String>> {
        self.files.lock().unwrap().ranges.clone()
    }
}
