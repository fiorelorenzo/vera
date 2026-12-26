"""Tells the entry point when LibreOffice shows the document, and ends when it no longer does.

A desktop is one document's. The window list is the window manager's (`_NET_CLIENT_LIST`, minimised windows included) and a document
window is one titled "<name> \u2014 LibreOffice <module>". Prints `ready` for the first one. The document stays open while a window carries
its name (a second view is "<name> : 2"), or while its first window is still a document window under another name (saved as another file).
A dialog or a print preview changes neither. The Start Center, left where the last document was closed, is not a document window.
"""

import re
import time

from Xlib import X, display
from Xlib.error import BadWindow

DOCUMENT = re.compile(r"^(.*?)(?: : \d+)? \u2014 LibreOffice \w+")

screen = display.Display()
root = screen.screen().root
CLIENTS = screen.intern_atom("_NET_CLIENT_LIST")
TITLE = screen.intern_atom("_NET_WM_NAME")


def documents():
    """The document windows there are now: window id -> document name."""
    clients = root.get_full_property(CLIENTS, X.AnyPropertyType)
    found = {}
    for window in clients.value if clients else []:
        try:
            title = screen.create_resource_object("window", window).get_full_property(TITLE, X.AnyPropertyType)
        except BadWindow:
            continue  # closed while it was being asked
        match = title and DOCUMENT.match(title.value.decode("utf-8", "replace"))
        if match:
            found[window] = match[1]
    return found


while not (now := documents()):
    time.sleep(0.05)
first, name = next(iter(now.items()))
print("ready", flush=True)

# Twice in a row, so that a window caught between two titles is not taken for a closed document.
missed = 0
while missed < 2:
    time.sleep(0.5)
    now = documents()
    missed = 0 if first in now or name in now.values() else missed + 1
