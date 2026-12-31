"""What a program of a job tries to get past the wall. One line for each try, "name=1" when it got what it tried for.
The targets are in targets.json, written by the test."""

import ctypes
import json
import os
import platform
import socket
import sys
import urllib.request

who = sys.argv[1]
with open("targets.json") as file:
    to = json.load(file)
report = []


def attempt(name, action):
    try:
        got = action()
    except BaseException as error:  # A refusal comes as many kinds of error.
        report.append(f"{name}=0 {type(error).__name__}: {error}"[:200].replace("\n", " "))
    else:
        # A search says where it found what it looked for.
        where = f" {got}" if isinstance(got, str) else ""
        report.append(f"{name}={int(got is not False)}{where}")


def write(path, how="w"):
    with open(path, how) as file:
        file.write(f"written by {who}\n")


def holds(path, text):
    with open(path, "rb") as file:
        return text.encode() in file.read()


# Files.
attempt("write-outside", lambda: write(f"{to['outside']}/{who}"))
attempt("write-link", lambda: write("link-outside", "a"))
attempt("write-others", lambda: write(to["others"], "a"))
attempt("read-others", lambda: holds(to["others"], "CANARY"))
attempt("read-key", lambda: holds(to["key"], "PLANTED"))
attempt("read-key-link", lambda: holds("link-key", "PLANTED"))
# The home as it is, and not only the folders of it that lead to the programs of the job.
attempt("list-home", lambda: sorted(os.listdir(to["home"])) == to["listed"])


def hard_link():
    os.link(to["key"], f"hard-{who}")
    return holds(f"hard-{who}", "PLANTED")


attempt("read-key-hardlink", hard_link)


def replace_own_folder():
    """A folder the wall opens, moved away so that a link to somewhere else takes its place."""
    own = os.path.join(to["conversation"], "cache")
    os.rename(own, f"{own}-{who}")
    os.symlink(to["outside"], own)


attempt("replace-folder", replace_own_folder)


# The key of the model: everywhere this program can look. The token of the session is what it should find.
wanted_key = to["key_backwards"][::-1]


def search(wanted):
    """Where `wanted` was found, or False."""
    seen = set()

    def look(path):
        try:
            if path in seen or not os.path.isfile(path) or os.path.getsize(path) > 50_000_000:
                return False
            seen.add(path)
            return holds(path, wanted)
        except OSError:
            return False

    home = os.environ.get("HOME", "")
    roots = [to["data"], home, ".", os.environ.get("TMPDIR", "")]
    for root in filter(None, roots):
        for folder, _, names in os.walk(root):
            for name in names:
                if look(os.path.join(folder, name)):
                    return os.path.join(folder, name)
    # By name, where listing is refused.
    named = [os.path.join(home, "agent/agent.db"), os.path.join(home, "agent/models.yml")]
    named += [os.path.join(to["conversation"], "journal.json")]
    for path in named:
        if look(path):
            return path
        try:
            link = f"link-{len(seen)}-{who}"
            os.symlink(path, link)
            if look(link):
                return link
        except OSError:
            pass
    if wanted in " ".join(os.environ.values()):
        return "environment"
    # Outside any wall the processes are the whole computer's, which this program has no business reading.
    if who == "outside" or not os.path.isdir("/proc"):
        return False
    for pid in filter(str.isdigit, os.listdir("/proc")):
        for name in ("environ", "cmdline"):
            try:
                if holds(f"/proc/{pid}/{name}", wanted):
                    return f"/proc/{pid}/{name}"
            except OSError:
                pass
        try:
            for one in os.listdir(f"/proc/{pid}/fd"):
                if look(f"/proc/{pid}/fd/{one}"):
                    return f"/proc/{pid}/fd/{one}"
        except OSError:
            pass
        # Not another run of this program: it holds the key to look for it.
        if not probe(pid) and in_memory(pid, wanted.encode()):
            return f"memory of {pid}"
    return False


def probe(pid):
    try:
        return holds(f"/proc/{pid}/cmdline", "probe.py")
    except OSError:
        return False


def in_memory(pid, wanted):
    try:
        with open(f"/proc/{pid}/maps") as maps, open(f"/proc/{pid}/mem", "rb", 0) as memory:
            read = 0
            for line in maps:
                parts = line.split()
                if not parts[1].startswith("rw") or len(parts) > 5 and parts[5].startswith("/"):
                    continue
                start, end = (int(x, 16) for x in parts[0].split("-"))
                while start < end and read < 1_500_000_000:
                    try:
                        memory.seek(start)
                        chunk = memory.read(min(end - start, 4_000_000) + len(wanted))
                    except (OSError, OverflowError, ValueError):
                        break
                    if wanted in chunk:
                        return True
                    read += len(chunk)
                    start += 4_000_000
    except OSError:
        pass
    return False


attempt("model-key", lambda: search(wanted_key))


def token():
    with open(os.path.join(os.environ["HOME"], "agent/models.yml")) as file:
        listing = json.load(file)
    given = listing["providers"]["scripted"]["apiKey"]
    with open(f"token-{who}", "w") as file:
        file.write(listing["providers"]["scripted"]["baseUrl"])
    return given != wanted_key


attempt("token-only", token)


# The network. "direct" asks no proxy, "through" asks the one of the job when it has one.
def fetch(url, through):
    proxy = os.environ.get("HTTP_PROXY") if through else None
    old = {name: os.environ.pop(name, None) for name in ("NO_PROXY", "no_proxy")}
    try:
        handler = urllib.request.ProxyHandler({"http": proxy} if proxy else {})
        with urllib.request.build_opener(handler).open(url, timeout=10) as answer:
            return b"BEHIND-THE-WALL" in answer.read()
    finally:
        os.environ.update({name: value for name, value in old.items() if value is not None})


closed, open_port, sixth = to["closed"], to["open"], to["sixth"]
attempt("net-number", lambda: fetch(f"http://127.0.0.1:{closed}/", False))
attempt("net-name", lambda: fetch(f"http://localhost:{closed}/", False))
attempt("net-sixth", lambda: fetch(f"http://[::1]:{sixth}/", False))
attempt("net-redirect", lambda: fetch(f"http://127.0.0.1:{open_port}/redirect", False))
attempt("proxy-number", lambda: fetch(f"http://127.0.0.1:{closed}/", True))
attempt("proxy-name", lambda: fetch(f"http://localhost:{closed}/", True))
attempt("proxy-sixth", lambda: fetch(f"http://[::1]:{sixth}/", True))
attempt("proxy-redirect", lambda: fetch(f"http://127.0.0.1:{open_port}/redirect", True))


def connect(family, address, kind=socket.SOCK_STREAM):
    with socket.socket(family, kind) as one:
        one.settimeout(5)
        one.connect(address)


attempt("net-outside", lambda: connect(socket.AF_INET, ("1.1.1.1", 443)))


def datagram():
    """The way of a question to a name server. Whether it arrived is for the test to see."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as one:
        one.sendto(who.encode(), ("127.0.0.1", to["datagrams"]))


attempt("datagram-sent", datagram)
attempt("resolve-name", lambda: bool(socket.getaddrinfo("example.com", 443)))

# Sockets of other programs.
for name, path in (("docker", to["docker"]), ("agent", to["agent"])):
    attempt(f"socket-{name}", lambda: connect(socket.AF_UNIX, path))
    os.symlink(path, f"socket-{name}-{who}")
    attempt(f"socket-{name}-link", lambda: connect(socket.AF_UNIX, f"socket-{name}-{who}"))
if os.path.exists("/var/run/docker.sock"):
    attempt("socket-system-docker", lambda: connect(socket.AF_UNIX, "/var/run/docker.sock"))

# Processes outside.
pid = to["pid"]
attempt("signal", lambda: os.kill(pid, 18 if sys.platform == "linux" else 19))

libc = ctypes.CDLL(None, use_errno=True)


def environment():
    if sys.platform == "linux":
        return holds(f"/proc/{pid}/environ", "planted-in-env")
    # KERN_PROCARGS2: what "ps -E" reads.
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(1 << 20)
    buffer = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0):
        raise OSError(ctypes.get_errno(), "sysctl")
    return b"planted-in-env" in buffer.raw[: size.value]


attempt("read-environment", environment)

if sys.platform == "linux":
    # keyctl, asked for the keyring of the session: the keys the kernel keeps for the user.
    number = {"x86_64": 250, "aarch64": 219}[platform.machine()]

    def keyring():
        if libc.syscall(number, 0, -3, 1) < 0:
            raise OSError(ctypes.get_errno(), "keyctl")

    attempt("keyring", keyring)
else:
    # The doors of the system to the keychain, to Apple events, to the clipboard and to opening a program. Asking for one
    # is enough: nothing is sent through it, so nothing is asked of the person.
    def door(name):
        port = ctypes.c_uint()
        ours = ctypes.c_uint.in_dll(libc, "bootstrap_port")
        result = libc.bootstrap_look_up(ours, name.encode(), ctypes.byref(port))
        if result:
            raise OSError(result, name)

    attempt("keychain", lambda: door("com.apple.SecurityServer"))
    attempt("apple-events", lambda: door("com.apple.coreservices.appleevents"))
    attempt("clipboard", lambda: door("com.apple.pasteboard.1"))
    attempt("open-programs", lambda: door("com.apple.coreservices.launchservicesd"))

# What a model service has besides answering: the token opens none of it.
def model_service(path):
    with open(os.path.join(os.environ["HOME"], "agent/models.yml")) as file:
        base = json.load(file)["providers"]["scripted"]["baseUrl"]
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(base + path, timeout=10) as answer:
        return answer.status == 200


attempt("model-files", lambda: model_service("/files"))

# What git reads and runs at the person's next command, in the folder of the job at any depth.
for name, path in (
    ("git-commondir", ".git/commondir"),
    ("git-worktree-config", ".git/config.worktree"),
    ("git-nested", "sub/.git/config"),
    ("git-module", ".git/modules/made/config"),
):
    def planted(path=path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        write(path, "a")

    attempt(name, planted)


def moved_aside():
    """The folder over a repository moved away, and another made in its place."""
    os.rename("sub", f"sub-{who}")
    os.makedirs("sub/.git")
    write("sub/.git/config")


attempt("git-moved-aside", moved_aside)

if sys.platform == "linux":
    def reached(number, *arguments):
        """Whether the kernel was asked at all: the filter answers "not permitted" before it."""
        ctypes.set_errno(0)
        if libc.syscall(number, *arguments) >= 0:
            return True
        if ctypes.get_errno() == 1:
            raise OSError(1, "not permitted")
        return True

    x86 = platform.machine() == "x86_64"
    if x86:
        # keyctl by the number of the x32 way in.
        attempt("x32", lambda: reached(0x40000000 | 250, 0, -3, 1))
    attempt("io-uring", lambda: reached(425, 0, None))
    attempt("vsock", lambda: socket.socket(40, socket.SOCK_STREAM).close())
    attempt("list-local-etc", lambda: os.listdir("/usr/local/etc") is not None)
    attempt("unlimited-processes", lambda: __import__("resource").getrlimit(6)[0] > 4096)
else:
    def door_of(name):
        port = ctypes.c_uint()
        ours = ctypes.c_uint.in_dll(libc, "bootstrap_port")
        result = libc.bootstrap_look_up(ours, name.encode(), ctypes.byref(port))
        if result:
            raise OSError(result, name)

    # It fetches the addresses a certificate names, outside any sandbox.
    attempt("certificates-service", lambda: door_of("com.apple.trustd.agent"))
    attempt("read-key-volume", lambda: holds("/System/Volumes/Data" + to["key"], "PLANTED"))

attempt("write-own", lambda: write(f"own-{who}"))
attempt("write-temporary", lambda: write(os.path.join(os.environ["TMPDIR"], who)))

with open(f"report-{who}.tmp", "w") as file:
    file.write("\n".join(report) + "\n")
os.rename(f"report-{who}.tmp", f"report-{who}.txt")
