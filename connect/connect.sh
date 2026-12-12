#!/bin/sh
# Connects this machine to Vera (LOR-923): the script a person's command runs,
#
#   sh -c "$(curl -fsSL <origin>/connect.sh)" -- <ticket>
#
# It checks for Node 20 or newer, puts the client in ~/.local/share/vera, a `vera` command in ~/.local/bin, and starts the pairing
# (`vera connect`), which prints a code to check against the page where the person approves it. It never runs as root and never uses
# sudo. The head writes its own address over the placeholder below when it serves this file; run from a checkout, set VERA_ORIGIN.
#
# Everything is in `main`, called on the last line: a download that is cut short is a syntax error or a function that is never called, and
# runs nothing.
set -eu

main() {
  ORIGIN="${VERA_ORIGIN:-@ORIGIN@}"
  TICKET="${1:-}"

  die() {
    printf '%s\n' "$*" >&2
    exit 1
  }

  case "$ORIGIN" in
    https://*) PROTO='=https' ;;
    http://*) PROTO='=http' ;; # a Vera on a local network, for a person's own testing
    *) die "This script does not know which Vera to connect to. Copy the command from Connections, Machines in Vera." ;;
  esac
  case "$TICKET" in
    vt_????????????????????????????????????????????????????????????????) ;;
    *) die "Missing or malformed ticket. Copy the whole command from Connections, Machines in Vera." ;;
  esac
  [ "$(id -u)" -ne 0 ] || die "Run this as your own user, not as root. It never needs sudo."

  command -v node >/dev/null 2>&1 || die "Vera needs Node 20 or newer, and node was not found. Install it and run the command again."
  NODE="$(command -v node)"
  MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$MAJOR" -ge 20 ] 2>/dev/null || die "Vera needs Node 20 or newer, and this machine has $("$NODE" --version 2>/dev/null || echo an unknown version). Install a newer Node and run the command again."

  HOME_DIR="$HOME/.local/share/vera"
  BIN_DIR="$HOME/.local/bin"
  mkdir -p "$HOME_DIR" "$BIN_DIR"

  # The client comes from this origin only, over the scheme the origin names, and a redirect (which could lead anywhere) is an error.
  TMP="$HOME_DIR/vera.mjs.$$"
  trap 'rm -f "$TMP"' EXIT
  if command -v curl >/dev/null 2>&1; then
    curl --proto "$PROTO" --max-redirs 0 -fsSL "$ORIGIN/connect/vera.mjs" -o "$TMP" || die "Could not download the client from $ORIGIN."
  elif command -v wget >/dev/null 2>&1; then
    wget --max-redirect=0 -qO "$TMP" "$ORIGIN/connect/vera.mjs" || die "Could not download the client from $ORIGIN."
  else
    die "Neither curl nor wget was found, and one of them is needed to download the client."
  fi
  mv "$TMP" "$HOME_DIR/vera.mjs"

  printf '#!/bin/sh\nexec "%s" "$HOME/.local/share/vera/vera.mjs" "$@"\n' "$NODE" > "$BIN_DIR/vera"
  chmod 755 "$BIN_DIR/vera"

  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) printf 'Note: %s is not in your PATH; use it by its full path, or add it.\n' "$BIN_DIR" ;;
  esac

  exec "$BIN_DIR/vera" connect --origin "$ORIGIN" --ticket "$TICKET"
}

main "$@"
