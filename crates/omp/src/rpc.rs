//! The transport: one omp process, what it is told, what it says in order, and its end. Its stdout is always read, so
//! that an answer is never stuck behind an event, and what nobody read yet is bounded: omp waits for a while when it
//! is full, and is ended after that, so that it never waits for ever.

use crate::{
    Error,
    process::{self, MARK},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use omp_rpc::wire::{
    Command, ExtensionUiRequest, NegotiateProtocolCommand, ReadyEvent, RpcNotification,
    RpcResponse, RpcServerFrame,
};
use serde::Serialize;
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStderr, ChildStdout, Command as Process},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    task::JoinHandle,
    time::timeout,
};

/// omp writes no line longer than 1 MiB: what is bigger comes in chunks.
const LONGEST_LINE: u64 = 2 * 1024 * 1024;
/// And no frame longer than this, chunks put together.
const LONGEST_FRAME: usize = 64 * 1024 * 1024;
/// How much of what omp wrote on stderr is kept to say why it ended.
const LAST_WORDS: usize = 2000;

#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    /// For omp to start.
    pub ready: Duration,
    /// For omp to answer a command.
    pub answer: Duration,
    /// Bytes omp said and nobody read yet.
    pub backlog: usize,
    /// How long omp is made to wait when they are full.
    pub stall: Duration,
    /// For omp to close by itself once its input is closed.
    pub leave: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            ready: Duration::from_secs(60),
            answer: Duration::from_secs(30),
            backlog: 16 * 1024 * 1024,
            stall: Duration::from_secs(60),
            leave: Duration::from_secs(10),
        }
    }
}

#[derive(Debug)]
pub(crate) enum Said {
    Frame(Box<RpcNotification>),
    /// A call to the model is tried again, after this error.
    Retry(String),
    /// A frame the types of this omp do not read.
    Unreadable(String),
    /// Always the last one, with why when nobody asked for it.
    Ended(Option<String>),
}

/// What omp said, in order. The permit frees its share of the backlog when it is taken.
pub(crate) type Inbox = mpsc::UnboundedReceiver<(Said, Option<OwnedSemaphorePermit>)>;
type Outbox = mpsc::UnboundedSender<(Said, Option<OwnedSemaphorePermit>)>;

#[derive(Default)]
struct Waiting {
    /// Commands waiting for their answer, by id.
    pending: HashMap<String, oneshot::Sender<Result<Value, Error>>>,
    /// Callers waiting for the status our extension sets under a key.
    statuses: HashMap<&'static str, Vec<oneshot::Sender<String>>>,
    over: Option<String>,
}

#[derive(Default)]
struct Shared {
    waiting: Mutex<Waiting>,
    stderr: Mutex<Vec<u8>>,
}

impl Shared {
    fn waiting(&self) -> MutexGuard<'_, Waiting> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn last_words(&self) -> String {
        let stderr = self.stderr.lock().unwrap_or_else(PoisonError::into_inner);
        String::from_utf8_lossy(&stderr).trim().to_owned()
    }

    fn answer(&self, response: RpcResponse) {
        let Some(id) = response.id else { return };
        let Some(answer) = self.waiting().pending.remove(&id) else {
            return;
        };
        let result = if response.success {
            Ok(response.data.unwrap_or(Value::Null))
        } else {
            Err(Error::Refused {
                command: response.command,
                error: response.error.unwrap_or_default(),
            })
        };
        // The caller may have given up.
        let _ = answer.send(result);
    }

    fn over(&self, why: &str) {
        let mut waiting = self.waiting();
        waiting.over = Some(why.to_owned());
        for (_, answer) in waiting.pending.drain() {
            let _ = answer.send(Err(Error::Ended(why.to_owned())));
        }
        waiting.statuses.clear();
    }
}

pub(crate) struct Rpc {
    shared: Arc<Shared>,
    input: mpsc::UnboundedSender<Vec<u8>>,
    /// Dropping it ends omp too.
    stop: watch::Sender<bool>,
    ended: watch::Receiver<bool>,
    pid: u32,
    next: AtomicU64,
    answer: Duration,
}

impl Rpc {
    /// Starts `command`, which runs omp, and agrees on the protocol with it. Every process of it carries `mark`.
    pub(crate) async fn start(
        mut command: Process,
        mark: String,
        limits: Limits,
    ) -> Result<(Self, Inbox), Error> {
        command
            .env(MARK, &mark)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // A group of its own: a signal to the terminal of the runner does not reach it, and it can be ended whole.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn()?;
        let (Some(mut stdin), Some(stdout), Some(stderr), Some(pid)) = (
            child.stdin.take(),
            child.stdout.take(),
            child.stderr.take(),
            child.id(),
        ) else {
            return Err(Error::Ended("it left no way to talk to it".into()));
        };
        let shared = Arc::new(Shared::default());
        let (input, mut lines) = mpsc::unbounded_channel::<Vec<u8>>();
        let (fail, failed) = mpsc::channel(2);
        let writer = tokio::spawn({
            let fail = fail.clone();
            async move {
                while let Some(line) = lines.recv().await {
                    if let Err(error) = stdin.write_all(&line).await {
                        let _ = fail.send(format!("it stopped listening: {error}")).await;
                        break;
                    }
                }
            }
        });
        let (outbox, inbox) = mpsc::unbounded_channel();
        let (ready, readied) = oneshot::channel();
        let reader = tokio::spawn({
            let reading = Reading {
                shared: shared.clone(),
                outbox: outbox.clone(),
                backlog: Arc::new(Semaphore::new(limits.backlog)),
                limits,
                ready: Some(ready),
            };
            async move {
                let mut stdout = stdout;
                let why = reading.run(&mut stdout).await;
                let _ = fail.send(why).await;
                // Closed only now: omp dies of writing to a closed output, and the reason has to be there before its
                // end is seen.
                drop(stdout);
            }
        });
        let listener = tokio::spawn(listen(stderr, shared.clone()));
        let (stop, stopped) = watch::channel(false);
        let (gone, ended) = watch::channel(false);
        tokio::spawn(
            Supervised {
                child,
                pid,
                mark,
                writer,
                reader,
                listener,
                shared: shared.clone(),
                outbox,
                leave: limits.leave,
            }
            .run(stopped, failed, gone),
        );
        let rpc = Self {
            shared,
            input,
            stop,
            ended,
            pid,
            next: AtomicU64::new(1),
            answer: limits.answer,
        };
        let ready: ReadyEvent = match timeout(limits.ready, readied).await {
            Ok(Ok(ready)) => ready,
            Ok(Err(_)) => return Err(rpc.why_not().await),
            Err(_) => {
                rpc.close().await;
                return Err(Error::Timeout("ready".into()));
            }
        };
        // Without it a frame longer than a line arrives cut.
        if ready
            .supported_protocol_versions
            .is_some_and(|versions| versions.contains(&2))
        {
            rpc.call(NegotiateProtocolCommand {
                protocol_version: 2,
            })
            .await?;
        }
        Ok((rpc, inbox))
    }

    async fn why_not(&self) -> Error {
        self.gone().await;
        let why = self.shared.waiting().over.clone();
        Error::Ended(why.unwrap_or_default())
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    pub(crate) async fn call<C: Command>(&self, command: C) -> Result<C::Output, Error> {
        let limit = C::TIMEOUT_MS.map_or(self.answer, Duration::from_millis);
        let data = self.request(C::NAME, frame(&command)?, limit).await?;
        C::decode((!data.is_null()).then_some(data))
            .map_err(|e| Error::Protocol(format!("the answer to {}: {e}", C::NAME)))
    }

    /// A command omp's types do not have all the fields of.
    pub(crate) async fn ask(
        &self,
        kind: &'static str,
        fields: Map<String, Value>,
    ) -> Result<Value, Error> {
        self.request(kind, fields, self.answer).await
    }

    /// Gives omp a command of our extension. It returns when omp has taken it, before the command has run: omp says it
    /// ran only when the work it started is over. Commands start in the order they are given.
    pub(crate) async fn run(&self, line: String) -> Result<(), Error> {
        let mut fields = Map::new();
        fields.insert("message".into(), Value::String(line));
        self.request("prompt", fields, self.answer).await?;
        Ok(())
    }

    async fn request(
        &self,
        kind: &'static str,
        mut fields: Map<String, Value>,
        limit: Duration,
    ) -> Result<Value, Error> {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        fields.insert("id".into(), Value::String(id.clone()));
        fields.insert("type".into(), Value::String(kind.into()));
        let (answer, answered) = oneshot::channel();
        {
            let mut waiting = self.shared.waiting();
            if let Some(why) = &waiting.over {
                return Err(Error::Ended(why.clone()));
            }
            waiting.pending.insert(id.clone(), answer);
        }
        self.send(&fields)?;
        match timeout(limit, answered).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(Error::Ended("it is closing".into())),
            Err(_) => {
                self.shared.waiting().pending.remove(&id);
                Err(Error::Timeout(kind.into()))
            }
        }
    }

    pub(crate) fn send(&self, frame: &impl Serialize) -> Result<(), Error> {
        let mut line = serde_json::to_vec(frame)
            .map_err(|e| Error::Protocol(format!("a frame that cannot be written: {e}")))?;
        line.push(b'\n');
        self.input
            .send(line)
            .map_err(|_| Error::Ended("it is not listening".into()))
    }

    /// The next status our extension sets under `key`.
    pub(crate) fn status(&self, key: &'static str) -> oneshot::Receiver<String> {
        let (tell, told) = oneshot::channel();
        let mut waiting = self.shared.waiting();
        if waiting.over.is_none() {
            waiting.statuses.entry(key).or_default().push(tell);
        }
        told
    }

    /// Ends omp and everything it started, without waiting for it.
    pub(crate) fn end(&self) {
        // An error means nothing is left to end.
        let _ = self.stop.send(true);
    }

    /// Ends omp and everything it started, and returns when they are gone.
    pub(crate) async fn close(&self) {
        self.end();
        self.gone().await;
    }

    async fn gone(&self) {
        // The sender lives as long as the process does: an error means it is over too.
        let _ = self.ended.clone().wait_for(|gone| *gone).await;
    }
}

/// The fields of a command, as omp reads them.
fn frame(command: &impl Serialize) -> Result<Map<String, Value>, Error> {
    match serde_json::to_value(command) {
        Ok(Value::Object(fields)) => Ok(fields),
        _ => Err(Error::Protocol("a command that is not an object".into())),
    }
}

/// Waits for the end of the process, however it comes, and leaves nothing of it.
struct Supervised {
    child: Child,
    pid: u32,
    mark: String,
    writer: JoinHandle<()>,
    reader: JoinHandle<()>,
    listener: JoinHandle<()>,
    shared: Arc<Shared>,
    outbox: Outbox,
    leave: Duration,
}

impl Supervised {
    async fn run(
        mut self,
        mut stopped: watch::Receiver<bool>,
        mut failed: mpsc::Receiver<String>,
        gone: watch::Sender<bool>,
    ) {
        let (mut asked, mut why, mut exit) = (false, None, None);
        tokio::select! {
            status = self.child.wait() => exit = status.ok(),
            // Asked to stop, or nobody holds the session any more.
            _ = stopped.changed() => asked = true,
            reason = failed.recv() => why = reason,
        }
        // Its end and the reason for it can be there at once, and either may be seen first.
        if !asked && why.is_none() {
            why = failed.try_recv().ok();
        }
        // Closes omp's input: it saves what it has and leaves.
        self.writer.abort();
        if exit.is_none() {
            // After a failure it gets the time to leave too: it has most often left already.
            exit = timeout(self.leave, self.child.wait())
                .await
                .ok()
                .and_then(Result::ok);
        }
        if exit.is_none() {
            self.end(Some(self.pid)).await;
            process::end_group(self.pid);
            let _ = self.child.kill().await;
        }
        // What it left behind.
        self.end(None).await;
        process::end_group(self.pid);
        // What it said last is read before its end is told, unless nobody takes it.
        if timeout(Duration::from_secs(2), &mut self.reader)
            .await
            .is_err()
        {
            self.reader.abort();
        }
        if timeout(Duration::from_secs(1), &mut self.listener)
            .await
            .is_err()
        {
            self.listener.abort();
        }
        let reason = (!asked).then(|| {
            let status = exit.map(|status| status.to_string());
            let words = self.shared.last_words();
            [why, status, (!words.is_empty()).then_some(words)]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("; ")
        });
        self.shared
            .over(reason.as_deref().unwrap_or("it was closed"));
        let _ = self.outbox.send((Said::Ended(reason), None));
        let _ = gone.send(true);
    }

    async fn end(&self, root: Option<u32>) {
        let mark = self.mark.clone();
        // Reading every process of the computer is not work for the runtime.
        let _ = tokio::task::spawn_blocking(move || process::end(root, MARK, &mark)).await;
    }
}

async fn listen(mut stderr: ChildStderr, shared: Arc<Shared>) {
    let mut read = [0; 1024];
    while let Ok(n @ 1..) = stderr.read(&mut read).await {
        let mut kept = shared.stderr.lock().unwrap_or_else(PoisonError::into_inner);
        kept.extend_from_slice(&read[..n]);
        let over = kept.len().saturating_sub(LAST_WORDS);
        kept.drain(..over);
    }
}

struct Reading {
    shared: Arc<Shared>,
    outbox: Outbox,
    backlog: Arc<Semaphore>,
    limits: Limits,
    ready: Option<oneshot::Sender<ReadyEvent>>,
}

impl Reading {
    /// Reads until omp stops talking, and says why it did.
    async fn run(mut self, stdout: &mut ChildStdout) -> String {
        let mut stdout = BufReader::new(stdout);
        let mut line = Vec::new();
        let mut chunks = Chunks::default();
        loop {
            line.clear();
            match (&mut stdout)
                .take(LONGEST_LINE)
                .read_until(b'\n', &mut line)
                .await
            {
                Ok(0) => return "it closed its output".into(),
                Ok(_) => {}
                Err(error) => return format!("its output could not be read: {error}"),
            }
            if line.len() as u64 == LONGEST_LINE && line.last() != Some(&b'\n') {
                return "it sent a line longer than it may".into();
            }
            let text = line.trim_ascii();
            if text.is_empty() {
                continue;
            }
            let value: Value = match serde_json::from_slice(text) {
                Ok(value) => value,
                Err(error) => return format!("it sent what is not a frame: {error}"),
            };
            let (value, size) = match chunks.push(value, text.len()) {
                Ok(Some(whole)) => whole,
                Ok(None) => continue,
                Err(error) => return error,
            };
            if let Err(error) = self.take(value, size).await {
                return error;
            }
        }
    }

    async fn take(&mut self, value: Value, size: usize) -> Result<(), String> {
        let kind = value["type"].as_str().unwrap_or_default().to_owned();
        // Read here: the generated type holds the delay as a whole number, and omp can say it with a fraction. A try
        // with no wait is another model or account taking over, which is said on its own.
        if kind == "auto_retry_start" && value["delayMs"].as_f64() == Some(0.0) {
            return Ok(());
        }
        let said = if kind == "auto_retry_start" {
            Said::Retry(
                value["errorMessage"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        } else {
            match RpcServerFrame::from_value(value) {
                Ok(RpcServerFrame::Response(response)) => {
                    self.shared.answer(response);
                    return Ok(());
                }
                Ok(RpcServerFrame::RpcNotification(RpcNotification::Ready(ready))) => {
                    if let Some(tell) = self.ready.take() {
                        let _ = tell.send(ready);
                    }
                    return Ok(());
                }
                Ok(RpcServerFrame::RpcNotification(RpcNotification::ExtensionUiRequest(
                    ExtensionUiRequest::SetStatus(status),
                ))) => {
                    let mut waiting = self.shared.waiting();
                    if let Some(callers) = waiting.statuses.remove(status.status_key.as_str()) {
                        let text = status.status_text.unwrap_or_default();
                        for caller in callers {
                            let _ = caller.send(text.clone());
                        }
                    }
                    return Ok(());
                }
                Ok(RpcServerFrame::RpcNotification(notification)) => {
                    Said::Frame(Box::new(notification))
                }
                // We register no tool and no address of ours, so omp asks for none.
                Ok(RpcServerFrame::RpcHostRequest(_) | RpcServerFrame::Unknown(_)) => return Ok(()),
                Err(error) => Said::Unreadable(format!("{kind}: {error}")),
            }
        };
        let share = u32::try_from(size.min(self.limits.backlog)).unwrap_or(u32::MAX);
        let permit = timeout(
            self.limits.stall,
            self.backlog.clone().acquire_many_owned(share),
        )
        .await
        .map_err(|_| "nobody reads what it says".to_owned())?
        .map_err(|_| "it is closing".to_owned())?;
        // Nobody may be listening any more, and the process is still to be ended in order.
        let _ = self.outbox.send((said, Some(permit)));
        Ok(())
    }
}

/// A frame longer than a line arrives in pieces, one after the other.
#[derive(Default)]
struct Chunks {
    of: Option<Partial>,
}

struct Partial {
    id: String,
    count: u64,
    next: u64,
    length: usize,
    bytes: Vec<u8>,
}

impl Chunks {
    /// The frame and its length, once it is whole.
    fn push(&mut self, value: Value, size: usize) -> Result<Option<(Value, usize)>, String> {
        if value["type"] != "rpc_chunk" {
            return match self.of {
                Some(_) => Err("a frame in pieces was cut off".into()),
                None => Ok(Some((value, size))),
            };
        }
        let bad = || "a piece of a frame that makes no sense".to_owned();
        let (Some(id), Some(index), Some(count), Some(length), Some(data)) = (
            value["chunkId"].as_str(),
            value["index"].as_u64(),
            value["count"].as_u64(),
            value["byteLength"].as_u64(),
            value["data"].as_str(),
        ) else {
            return Err(bad());
        };
        let length = usize::try_from(length)
            .ok()
            .filter(|l| *l <= LONGEST_FRAME)
            .ok_or_else(bad)?;
        let partial = self.of.get_or_insert_with(|| Partial {
            id: id.to_owned(),
            count,
            next: 0,
            length,
            bytes: Vec::new(),
        });
        if partial.id != id
            || partial.count != count
            || partial.length != length
            || partial.next != index
        {
            return Err(bad());
        }
        STANDARD
            .decode_vec(data, &mut partial.bytes)
            .map_err(|_| bad())?;
        partial.next += 1;
        if partial.bytes.len() > length {
            return Err(bad());
        }
        if partial.next < count {
            return Ok(None);
        }
        let Some(whole) = self.of.take().filter(|p| p.bytes.len() == length) else {
            return Err(bad());
        };
        let value = serde_json::from_slice(&whole.bytes).map_err(|_| bad())?;
        Ok(Some((value, length)))
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
#[path = "rpc_tests.rs"]
mod tests;
