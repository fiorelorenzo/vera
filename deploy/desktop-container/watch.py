"""Tells the entry point when LibreOffice shows the document, or the question it asks before it, and ends when it no longer shows the document.

A desktop is one document's. The window list is the window manager's (`_NET_CLIENT_LIST`, minimised windows included) and a document
window is one titled "<name> \u2014 LibreOffice <module>". Prints `ready` for the first one, or for another window that stays up with no
document behind it (the import settings of a CSV, a password), which the desktop's caller then answers. The document stays open while a
window carries its name (a second view is "<name> : 2"), or while its first window is still a document window under another name (saved as
another file). A dialog or a print preview changes neither. The Start Center, left where the last document was closed, is not a document window.
"""

import re
import time

from Xlib import X, display
from Xlib.error import BadWindow

DOCUMENT = re.compile(r"^(.*?)(?: : \d+)? \u2014 LibreOffice \w+")
# A window with no document behind it is a question once it has stayed this long: one on the way to the document is gone by then.
QUESTION_S = 2

screen = display.Display()
root = screen.screen().root
CLIENTS = screen.intern_atom("_NET_CLIENT_LIST")
TITLE = screen.intern_atom("_NET_WM_NAME")


def windows():
    """The windows there are now: window id -> title."""
    clients = root.get_full_property(CLIENTS, X.AnyPropertyType)
    found = {}
    for window in clients.value if clients else []:
        try:
            title = screen.create_resource_object("window", window).get_full_property(TITLE, X.AnyPropertyType)
        except BadWindow:
            continue  # closed while it was being asked
        found[window] = title.value.decode("utf-8", "replace") if title else ""
    return found


def documents(shown):
    """The document windows among them: window id -> document name."""
    return {window: match[1] for window, title in shown.items() if (match := DOCUMENT.match(title))}


since = None
told = False
while not (now := documents(shown := windows())):
    since = (since or time.monotonic()) if shown else None
    if not told and since is not None and time.monotonic() - since >= QUESTION_S:
        told = True
        print("ready", flush=True)
    time.sleep(0.05)
first, name = next(iter(now.items()))
if not told:
    print("ready", flush=True)

# Twice in a row, so that a window caught between two titles is not taken for a closed document.
missed = 0
while missed < 2:
    time.sleep(0.5)
    now = documents(windows())
    missed = 0 if first in now or name in now.values() else missed + 1
