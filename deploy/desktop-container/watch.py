"""Tells the entry point when LibreOffice shows the document, or the question it asks before it, and ends when it no longer shows the document.

One question it never leaves to anybody: whether to update a document's links. Calc and Writer have a setting that never updates them
(lockdown.xcd); Impress and Draw have none and ask, with "yes" as the default, so the question is answered "no" here.

A desktop is one document's. The window list is the window manager's (`_NET_CLIENT_LIST`, minimised windows included) and a document
window is one titled "<name> \u2014 LibreOffice <module>". Prints `ready` for the first one, or for another window that stays up with no
document behind it (the import settings of a CSV, a password), which the desktop's caller then answers. The document stays open while a
window carries its name (a second view is "<name> : 2"), or while its first window is still a document window under another name (saved as
another file). A dialog or a print preview changes neither. The Start Center, left where the last document was closed, is not a document window.
"""

import re
import sys
import time

import pyatspi
from Xlib import X, display
from Xlib.error import BadWindow

DOCUMENT = re.compile(r"^(.*?)(?: : \d+)? \u2014 LibreOffice \w+")
# A window with no document behind it is a question once it has stayed this long: one on the way to the document is gone by then.
QUESTION_S = 2
# What LibreOffice says in its question about links (the desktop's language is always English).
LINKS = "links to external data"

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


def refuse_links():
    """Answers "no" to the question about links, where it is the one being asked."""
    try:
        for app in pyatspi.Registry.getDesktop(0):
            for dialog in app or ():
                if dialog is None or dialog.getRole() not in (pyatspi.ROLE_DIALOG, pyatspi.ROLE_ALERT):
                    continue
                inside = pyatspi.findAllDescendants(dialog, lambda node: True)
                if not any(LINKS in f"{node.name} {node.description}" for node in [dialog, *inside]):
                    continue
                for node in inside:
                    if node.getRole() == pyatspi.ROLE_PUSH_BUTTON and node.name == "No":
                        node.queryAction().doAction(0)
                        print("desktop: the question about updating links was answered no", file=sys.stderr, flush=True)
    except Exception as error:  # a window that went away while it was being read: asked again in a moment
        print(f"desktop: the question on screen could not be read ({type(error).__name__})", file=sys.stderr, flush=True)


since = None
asked = 0.0
told = False
while not (now := documents(shown := windows())):
    since = (since or time.monotonic()) if shown else None
    if since is not None and time.monotonic() - asked >= 0.5:
        asked = time.monotonic()
        refuse_links()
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
