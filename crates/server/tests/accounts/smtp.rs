//! A stand-in for a mail server: plain SMTP on this machine, which keeps what it is given. It refuses every address of
//! `@refused.example`.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time,
};

/// A mail that arrived.
#[derive(Debug, Clone)]
pub struct Mail {
    pub to: String,
    /// Everything, with the encoding of its lines undone.
    pub said: String,
}

impl Mail {
    /// The link of an invitation in it.
    pub fn link(&self) -> String {
        let at = self
            .said
            .find("/invite/")
            .expect("no invitation in the mail");
        let start = self.said[..at].rfind("http").unwrap();
        let token = self.said[at + 8..]
            .find(|c: char| !c.is_ascii_hexdigit())
            .unwrap();
        self.said[start..at + 8 + token].to_string()
    }
}

#[derive(Clone)]
pub struct Mailboxes {
    pub url: String,
    got: Arc<Mutex<Vec<Mail>>>,
}

impl Mailboxes {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("smtp://{}", listener.local_addr().unwrap());
        let got: Arc<Mutex<Vec<Mail>>> = Arc::default();
        let kept = got.clone();
        tokio::spawn(async move {
            while let Ok((line, _)) = listener.accept().await {
                tokio::spawn(serve(line, kept.clone()));
            }
        });
        Self { url, got }
    }

    /// Every mail that arrived for `to`.
    pub fn of(&self, to: &str) -> Vec<Mail> {
        let got = self.got.lock().unwrap();
        got.iter().filter(|mail| mail.to == to).cloned().collect()
    }

    pub fn all(&self) -> usize {
        self.got.lock().unwrap().len()
    }

    /// The newest mail to `to`, waited for.
    pub async fn newest(&self, to: &str) -> Mail {
        time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(mail) = self.of(to).pop() {
                    return mail;
                }
                time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no mail for {to}"))
    }
}

async fn serve(line: TcpStream, got: Arc<Mutex<Vec<Mail>>>) {
    let (read, mut write) = line.into_split();
    let mut lines = BufReader::new(read).lines();
    let mut to = String::new();
    let mut say = async |text: &str| write.write_all(format!("{text}\r\n").as_bytes()).await;
    if say("220 stand-in").await.is_err() {
        return;
    }
    while let Ok(Some(command)) = lines.next_line().await {
        let upper = command.to_ascii_uppercase();
        let answered = if upper.starts_with("EHLO") {
            say("250-stand-in\r\n250 8BITMIME").await
        } else if upper.starts_with("RCPT TO:") {
            to = command[8..].trim().trim_matches(['<', '>']).to_string();
            if to.ends_with("@refused.example") {
                say("550 no such mailbox").await
            } else {
                say("250 ok").await
            }
        } else if upper == "DATA" {
            let _ = say("354 go on").await;
            let mut data = String::new();
            while let Ok(Some(line)) = lines.next_line().await {
                if line == "." {
                    break;
                }
                data.push_str(line.strip_prefix('.').unwrap_or(&line));
                data.push('\n');
            }
            let said =
                quoted_printable::decode(&data, quoted_printable::ParseMode::Robust).unwrap();
            got.lock().unwrap().push(Mail {
                to: to.clone(),
                said: String::from_utf8_lossy(&said).into_owned(),
            });
            say("250 kept").await
        } else if upper == "QUIT" {
            let _ = say("221 bye").await;
            return;
        } else {
            say("250 ok").await
        };
        if answered.is_err() {
            return;
        }
    }
}
