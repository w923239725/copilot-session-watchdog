import datetime
import json
from pathlib import Path
import re
import sys
import time

import gi
gi.require_version("Atspi", "2.0")
gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Atspi as A, Gdk, GLib, Gtk


def key(text):
    return re.sub(r"[^\w]", "", text)[:36]


def local_time(timestamp):
    return datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00")).astimezone().strftime("%m-%d-%H-%M")


class History:
    def __init__(self):
        self.offset = 0
        self.entries = {}
        self.inode = None

    def refresh(self, path):
        stat = path.stat()
        reset = stat.st_ino != self.inode or stat.st_size < self.offset
        if reset:
            self.entries.clear()
            self.inode = stat.st_ino
            self.offset = max(0, stat.st_size - 4 * 1024 * 1024)
            if self.offset:
                with path.open("rb") as stream:
                    stream.seek(self.offset - 1)
                    stream.readline()
                    self.offset = stream.tell()
        if stat.st_size == self.offset:
            return reset
        changed = reset
        with path.open("rb") as stream:
            stream.seek(self.offset)
            for line in stream:
                if not line.endswith(b"\n"):
                    break
                self.offset += len(line)
                if b'assistant.message"' not in line:
                    continue
                try:
                    event = json.loads(line)
                    data = event["data"]
                    if (event["type"] != "assistant.message" or event.get("agentId")
                            or data.get("phase") != "final_answer"):
                        continue
                    name = key(data["content"])
                    if name:
                        self.entries[event["id"]] = (name, event["timestamp"])
                        changed = True
                except (ValueError, KeyError, TypeError) as error:
                    print("Invalid timestamp event:", error, file=sys.stderr)
        return changed


def children(node):
    for i in range(node.get_child_count()):
        child = node.get_child_at_index(i)
        if child:
            yield child


def rect(node):
    return A.Component.get_extents(node, A.CoordType.SCREEN)


def showing(node):
    return node.get_state_set().contains(A.StateType.SHOWING)


def transcript(root):
    stack = [root]
    while stack:
        node = stack.pop()
        try:
            role = node.get_role()
            if role == A.Role.LANDMARK:
                if node.get_name() == "Conversation transcript" and showing(node):
                    return node
                if node.get_attributes().get("tag") != "main":
                    continue
            elif role not in (A.Role.FRAME, A.Role.PANEL, A.Role.FILLER, A.Role.SCROLL_PANE,
                              A.Role.DOCUMENT_WEB, A.Role.SECTION):
                continue
            stack.extend(children(node))
        except GLib.Error:
            # WebKit can retire a document during navigation.
            continue


class Stamp:
    def __init__(self, text):
        w = self.window = Gtk.Window(type=Gtk.WindowType.POPUP)
        w.set_visual(w.get_screen().get_rgba_visual())
        w.set_accept_focus(False)
        w.set_focus_on_map(False)
        w.set_resizable(False)
        w.set_name("stamp")
        label = Gtk.Label(label=text)
        w.add(label)
        label.show()
        size = label.get_preferred_size()[1]
        self.width, self.height = size.width, size.height
        w.resize(self.width, self.height)
        w.realize()
        w.get_window().set_pass_through(True)
        self.position = None

    def place(self, bounds, area):
        x = bounds.x - self.width - 15
        y = bounds.y + 12
        if (x < area.x + 5 or y < area.y + 2 or y + self.height > area.y + area.height - 110
                or self.height > 21 or self.width > 90):
            self.window.hide()
            self.position = None
        elif self.position != (x, y):
            self.window.move(x, y)
            self.window.show_all()
            self.position = (x, y)


class Overlay:
    def __init__(self, directory):
        self.directory = directory
        self.histories = {}
        self.times = {}
        self.frame = self.chat = None
        self.labels = {}
        self.last_scan = self.last_history = self.last_check = self.fast_until = 0
        self.count = -1
        self.last_position = None
        self.dirty = True
        self.timer = None
        self.listener = A.EventListener.new(self.wake)
        self.apps = set()

    def refresh(self):
        live = set()
        changed = False
        for entry in self.directory.iterdir():
            if not entry.name.isdecimal():
                continue
            try:
                if not Path("/proc", entry.name).exists():
                    entry.unlink(missing_ok=True)
                    continue
                path = Path(entry.read_text()) / "events.jsonl"
                live.add(path)
                history = self.histories.setdefault(path, History())
                if history.refresh(path):
                    changed = True
            except FileNotFoundError:
                continue
        for path in self.histories.keys() - live:
            del self.histories[path]
            changed = True
        if changed:
            self.times.clear()
            for history in self.histories.values():
                for name, timestamp in history.entries.values():
                    # Do not guess between identical replies.
                    self.times[name] = timestamp if name not in self.times else None
            self.dirty = True

    def clear(self):
        for stamp in self.labels.values():
            stamp.window.destroy()
        self.labels.clear()
        self.chat = None
        self.dirty = True

    def active(self):
        for app in children(A.get_desktop(0)):
            if app.get_name() != "github":
                continue
            for frame in children(app):
                if frame.get_state_set().contains(A.StateType.ACTIVE):
                    return frame

    def scan(self):
        chat = self.chat or transcript(self.frame)
        if not chat:
            self.clear()
            return
        app = chat.get_application()
        if app not in self.apps:
            self.apps.add(app)
            for event in ("object:bounds-changed", "object:children-changed",
                          "object:visible-data-changed", "object:state-changed:showing"):
                self.listener.register_with_app(event, None, app)
        self.chat = chat
        self.count = chat.get_child_count()
        keep = {}
        for node in children(chat):
            if node.get_role() != A.Role.HEADING:
                continue
            name = node.get_name() or ""
            prefix = "Copilot said: "
            if not name.startswith(prefix):
                continue
            timestamp = self.times.get(key(name.removeprefix(prefix)))
            if not timestamp:
                continue
            text = local_time(timestamp)
            pair = (node, text)
            keep[pair] = self.labels.pop(pair, None) or Stamp(text)
        for old in self.labels.values():
            old.window.destroy()
        self.labels = keep
        self.dirty = False

    def wake(self, event, *_):
        if not self.chat:
            return
        if event.type.startswith("object:children-changed") and event.source == self.chat:
            self.dirty = True
        if self.timer and time.monotonic() > self.fast_until:
            GLib.source_remove(self.timer)
            self.timer = GLib.timeout_add(40, self.tick)
            self.fast_until = time.monotonic() + .12

    def update(self, now):
        if not self.frame or not self.frame.get_state_set().contains(A.StateType.ACTIVE):
            self.clear()
            self.frame = self.active()
            if not self.frame:
                return
        if now - self.last_history > 1:
            self.refresh()
            self.last_history = now
        if self.chat and now - self.last_check > .25:
            self.last_check = now
            if not showing(self.chat) or self.chat.get_state_set().contains(A.StateType.DEFUNCT):
                self.clear()
            elif self.chat.get_child_count() != self.count:
                self.dirty = True
        if (self.dirty and now - self.last_scan > (.35 if self.chat else 2)) or now - self.last_scan > 6:
            self.scan()
            self.last_scan = now
        if not self.chat or not self.labels:
            return
        area = None
        positions = []
        for (node, text), stamp in self.labels.items():
            bounds = rect(node)
            positions.append((bounds.x, bounds.y))
            if showing(node):
                if area is None:
                    area = rect(self.chat)
                if not stamp.position:
                    name = (node.get_name() or "").removeprefix("Copilot said: ")
                    timestamp = self.times.get(key(name))
                    if not timestamp or local_time(timestamp) != text:
                        self.dirty = True
                        continue
                stamp.place(bounds, area)
            else:
                stamp.window.hide()
                stamp.position = None
        if positions != self.last_position:
            self.fast_until = now + .18
            self.last_position = positions

    def tick(self):
        self.timer = None
        start = time.monotonic()
        try:
            self.update(start)
        except GLib.Error:
            self.clear()
            self.frame = None
        now = time.monotonic()
        delay = max(20, 40 - int((now - start) * 1000)) if now < self.fast_until else (450 if self.frame else 1200)
        self.timer = GLib.timeout_add(delay, self.tick)
        return False


if __name__ == "__main__":
    css = Gtk.CssProvider()
    css.load_from_data(b"#stamp, #stamp label {background:transparent; box-shadow:none; border:none; padding:0; margin:0; min-height:0; min-width:0; color:#129782; font:bold 12px monospace;}")
    Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    GLib.io_add_watch(0, GLib.PRIORITY_DEFAULT, GLib.IO_HUP | GLib.IO_ERR, lambda *_: Gtk.main_quit())
    overlay = Overlay(Path(sys.argv[1]))
    overlay.tick()
    Gtk.main()
