//! The transport against a program that speaks as omp does, written for each case in a shell script.

use super::*;
use std::path::PathBuf;

const READY: &str = r#"echo '{"type":"ready","supportedProtocolVersions":[1,2]}'
read -r line
printf '{"id":"%s","type":"response","command":"negotiate_protocol","success":true,"data":{"protocolVersion":2}}\n' "$(printf %s "$line" | sed 's/.*"id":"\([0-9]*\)".*/\1/')"
"#;

struct Script {
    folder: PathBuf,
}

impl Script {
    fn new(after_ready: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("vera-rpc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("omp.sh"), format!("{READY}{after_ready}")).unwrap();
        Self { folder }
    }

    async fn start(&self, limits: Limits) -> (Rpc, Inbox) {
        let mut command = Process::new("/bin/bash");
        command.arg("omp.sh").current_dir(&self.folder);
        Rpc::start(command, uuid::Uuid::new_v4().to_string(), limits)
            .await
            .unwrap()
    }

    /// The process ids the script wrote down.
    fn pids(&self) -> Vec<i32> {
        std::fs::read_to_string(self.folder.join("pids"))
            .unwrap_or_default()
            .split_whitespace()
            .map(|p| p.parse().unwrap())
            .collect()
    }
}

impl Drop for Script {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

async fn gone(pid: i32) -> bool {
    let pid = rustix::process::Pid::from_raw(pid).unwrap();
    for _ in 0..200 {
        if rustix::process::test_kill_process(pid).is_err() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

async fn next(inbox: &mut Inbox) -> Said {
    timeout(Duration::from_secs(10), inbox.recv())
        .await
        .unwrap()
        .unwrap()
        .0
}

fn notice(said: Said) -> String {
    match said {
        Said::Frame(frame) => match *frame {
            RpcNotification::RpcAgentEvent(omp_rpc::wire::RpcAgentEvent::Notice(notice)) => {
                notice.message
            }
            other => panic!("not a notice: {other:?}"),
        },
        other => panic!("not a frame: {other:?}"),
    }
}

#[tokio::test]
async fn frames_arrive_whole_and_in_order() {
    // The second one comes in two pieces.
    let script = Script::new(
        r#"
say() { printf '{"type":"notice","level":"info","message":"%s"}\n' "$1"; }
say first
long=$(head -c 1500000 /dev/zero | tr '\0' x)
printf '{"type":"notice","level":"info","message":"%s"}' "$long" > whole
size=$(wc -c < whole | tr -d ' ')
index=0
for from in 1 262145 524289 786433 1048577 1310721; do
    printf '{"type":"rpc_chunk","chunkId":"a","index":%s,"count":6,"byteLength":%s,"data":"%s"}\n' \
        $index "$size" "$(tail -c +$from whole | head -c 262144 | base64 | tr -d '\n')"
    index=$((index + 1))
done
say last
read -r line
"#,
    );
    let (rpc, mut inbox) = script.start(Limits::default()).await;
    assert_eq!(notice(next(&mut inbox).await), "first");
    assert_eq!(notice(next(&mut inbox).await).len(), 1_500_000);
    assert_eq!(notice(next(&mut inbox).await), "last");
    rpc.close().await;
    assert!(matches!(next(&mut inbox).await, Said::Ended(None)));
}

#[tokio::test]
async fn a_delay_with_a_fraction_is_read() {
    let script = Script::new(
        r#"echo '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":476.61,"errorMessage":"busy"}'
read -r line
"#,
    );
    let (rpc, mut inbox) = script.start(Limits::default()).await;
    assert!(matches!(next(&mut inbox).await, Said::Retry(error) if error == "busy"));
    rpc.close().await;
}

#[tokio::test]
async fn a_command_without_an_answer_times_out() {
    let script = Script::new("while read -r line; do :; done");
    let limits = Limits {
        answer: Duration::from_millis(200),
        ..Limits::default()
    };
    let (rpc, _inbox) = script.start(limits).await;
    let error = rpc.run("/vera-report".into()).await.unwrap_err();
    assert!(matches!(error, Error::Timeout(_)), "{error}");
    rpc.close().await;
}

#[tokio::test]
async fn the_end_is_noticed_with_its_reason() {
    let script = Script::new("read -r line; echo 'out of memory' >&2; exit 3");
    let (rpc, mut inbox) = script.start(Limits::default()).await;
    let error = rpc.run("/vera-report".into()).await.unwrap_err();
    assert!(matches!(error, Error::Ended(_)), "{error}");
    let Said::Ended(Some(why)) = next(&mut inbox).await else {
        panic!("the end was not told");
    };
    assert!(why.contains("out of memory") && why.contains('3'), "{why}");
    let later = rpc.run("/vera-report".into()).await.unwrap_err();
    assert!(matches!(later, Error::Ended(_)), "{later}");
}

#[tokio::test]
async fn closing_ends_everything_it_started_even_when_it_will_not_leave() {
    // One in the group, one in a group of its own as omp's commands are, and a program that ignores its input.
    let script = Script::new(
        r#"
sleep 100 & echo $! >> pids
set -m
sleep 100 & echo $! >> pids
set +m
echo $$ >> pids
echo '{"type":"notice","level":"info","message":"started"}'
trap '' TERM
while true; do sleep 1; done
"#,
    );
    let limits = Limits {
        leave: Duration::from_millis(200),
        ..Limits::default()
    };
    let (rpc, mut inbox) = script.start(limits).await;
    assert_eq!(notice(next(&mut inbox).await), "started");
    let pids = script.pids();
    assert_eq!(pids.len(), 3);
    rpc.close().await;
    for pid in pids {
        assert!(gone(pid).await, "{pid} still runs");
    }
}

#[tokio::test]
async fn dropping_the_session_ends_the_process() {
    let script = Script::new("echo $$ >> pids; while read -r line; do :; done; sleep 100");
    let limits = Limits {
        leave: Duration::from_millis(200),
        ..Limits::default()
    };
    let (rpc, mut inbox) = script.start(limits).await;
    drop(rpc);
    assert!(matches!(next(&mut inbox).await, Said::Ended(None)));
    assert!(gone(script.pids()[0]).await);
}

/// More than the backlog holds, each a kilobyte.
const FLOOD: &str = r#"
echo $$ >> pids
text=$(head -c 1000 /dev/zero | tr '\0' x)
for n in $(seq 1 200); do
    printf '{"type":"notice","level":"info","message":"%s %s"}\n' "$n" "$text"
done
read -r line
"#;

fn small() -> Limits {
    Limits {
        backlog: 8 * 1024,
        stall: Duration::from_millis(300),
        leave: Duration::from_millis(200),
        ..Limits::default()
    }
}

#[tokio::test]
async fn a_slow_reader_loses_nothing() {
    let script = Script::new(FLOOD);
    let (rpc, mut inbox) = script.start(small()).await;
    for n in 1..=200 {
        let said = next(&mut inbox).await;
        assert!(notice(said).starts_with(&format!("{n} ")));
        if n % 20 == 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    rpc.close().await;
}

#[tokio::test]
async fn a_reader_that_stopped_does_not_hold_omp_for_ever() {
    let script = Script::new(FLOOD);
    let (rpc, mut inbox) = script.start(small()).await;
    // Nothing is read: the process is ended all the same.
    rpc.gone().await;
    assert!(gone(script.pids()[0]).await);
    let mut last = next(&mut inbox).await;
    while let Ok((said, _)) = inbox.try_recv() {
        last = said;
    }
    let Said::Ended(Some(why)) = last else {
        panic!("the end was not told: {last:?}");
    };
    assert!(why.contains("nobody reads"), "{why}");
}
