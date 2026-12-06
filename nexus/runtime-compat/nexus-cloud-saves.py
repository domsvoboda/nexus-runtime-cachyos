# SPDX-License-Identifier: MIT
"""Explicit host-native PlayFab save choices, adapted from austinwilkerson's runtime PR #77."""
import sys

FIRST, SECOND, CANCEL, UNAVAILABLE = 10, 11, 12, 20


def arguments(argv):
    # The executable passes only numbers and standard UTC dates. In particular,
    # the process command line must not expose raw save descriptions or IDs.
    if len(argv) != 8 or argv[1] not in ('1', '2', '3', '4'):
        raise ValueError('invalid dialog arguments')
    kind, local_date, local_bytes, cloud_date, cloud_bytes, error, needed = argv[1:]
    return int(kind), (local_date, int(local_bytes)), (cloud_date, int(cloud_bytes)), error, int(needed)


def format_bytes(size):
    if not size:
        return 'Size not supplied'
    value = float(size)
    for unit in ('bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'):
        if value < 1024 or unit == 'EiB':
            return f'{size} bytes' if unit == 'bytes' else f'{value:.1f} {unit}'
        value /= 1024
    raise AssertionError('unreachable')


def make_dialog(Gtk, Gdk, Gio, params):
    kind, local, cloud, error, needed = params

    class SaveDialog(Gtk.Application):
        def __init__(self):
            super().__init__(flags=Gio.ApplicationFlags.NON_UNIQUE)
            self.result = CANCEL
            self.finished = False
            self.confirming = False

        @staticmethod
        def label(text, style=None):
            label = Gtk.Label(label=text, xalign=0, wrap=True)
            label.set_max_width_chars(72 if style != 'detail' else 28)
            if style:
                label.add_css_class(style)
            return label

        def card(self, heading, status, data):
            card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, hexpand=True)
            card.add_css_class('save-card')
            card.append(self.label(heading, 'title-3'))
            card.append(self.label(status, 'detail'))
            card.append(self.label(data[0], 'detail'))
            card.append(self.label(format_bytes(data[1]), 'detail'))
            return card

        def button(self, row, name, clicked):
            button = Gtk.Button(label=name)
            button.connect('clicked', clicked)
            row.append(button)
            return button

        def do_activate(self):
            try:
                self.build_window()
            except Exception:
                # PyGObject handles callback exceptions separately from app.run().
                # Quit even if a partially built window was already registered.
                self.finish(CANCEL)

        def build_window(self):
            self.window = Gtk.ApplicationWindow(application=self, title='Nexus: Cloud saves')
            self.window.set_default_size(710, -1)
            self.window.add_css_class('nexus-save')
            root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
            for side in ('top', 'bottom', 'start', 'end'):
                getattr(root, 'set_margin_' + side)(22)
            title = {1: 'Another device has not finished syncing', 2: 'Which progress do you want to keep?',
                     3: 'Your cloud save could not sync', 4: 'Your save needs more space'}[kind]
            intro = {
                1: 'For the newest progress, close the game on the other device, let its upload finish, then choose Retry.',
                2: 'Local and cloud progress differ. Cancel leaves the choice unresolved.',
                3: f'Synchronization failed ({error}). Check your connection before retrying. Cancelling does not delete local files.',
                4: f'Free space required: {format_bytes(needed)}. Free space, then retry.'}[kind]
            root.append(self.label('NEXUS / CLOUD SAVES', 'nexus-caption'))
            root.append(self.label(title, 'title-1'))
            root.append(self.label(intro))
            if kind in (1, 2):
                cards = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=12, homogeneous=True)
                cards.append(self.card('Unfinished session' if kind == 1 else 'Local save',
                                       'Not fully uploaded' if kind == 1 else 'On this computer', local))
                cards.append(self.card('Last completed cloud save' if kind == 1 else 'Cloud save',
                                       'Cloud save reported' if cloud[0] != 'Unknown date' or cloud[1] else
                                       'No completed save details supplied', cloud))
                root.append(cards)
                warning = ('Using the last completed save may replace local files. The other device will no longer '
                           'be able to upload its unfinished progress. '
                           'If no completed save exists, your profile may be missing.' if kind == 1 else
                           'The selected version will be used for synchronization.')
                root.append(self.label(warning, 'nexus-warning'))

            self.ack = Gtk.CheckButton(label='I understand that the other device cannot upload its unfinished progress.')
            self.ack.set_visible(False)
            self.ack.connect('toggled', lambda check: self.replace.set_sensitive(check.get_active()))
            root.append(self.ack)
            row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8, halign=Gtk.Align.END)
            self.cancel = self.button(row, 'Cancel', lambda *_: self.finish(CANCEL))
            if kind == 1:
                self.replace = self.button(row, 'Use last completed save…', self.confirm_cloud)
                self.retry = self.button(row, 'Retry sync', lambda *_: self.finish(SECOND))
            elif kind == 2:
                self.local = self.button(row, 'Use local save', lambda *_: self.finish(SECOND))
                self.cloud = self.button(row, 'Use cloud save', lambda *_: self.finish(FIRST))
            else:
                self.retry = self.button(row, 'Retry sync', lambda *_: self.finish(FIRST))
            root.append(row)
            self.window.set_child(root)
            self.window.connect('close-request', lambda *_: self.finish(CANCEL))
            keys = Gtk.EventControllerKey()
            keys.connect('key-pressed', self.key_pressed)
            self.window.add_controller(keys)
            css = Gtk.CssProvider()
            css.load_from_data(b'''
                .nexus-save { background: #15191f; color: #edf2f7; }
                .nexus-caption { color: #85dca7; font-weight: bold; }
                .save-card { background: #20262f; border: 1px solid #495668; border-radius: 12px; padding: 14px; }
                .nexus-warning { color: #ffe0aa; background: #30291f; border-radius: 8px; padding: 10px; }
                .nexus-save button { background: #2a333f; color: #edf2f7; }
                .nexus-save button:focus-visible { outline: 2px solid #85dca7; }
            ''')
            Gtk.StyleContext.add_provider_for_display(self.window.get_display(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
            self.cancel.grab_focus()
            self.window.present()

        def key_pressed(self, _controller, key, _code, _state):
            return self.finish(CANCEL) if key == Gdk.KEY_Escape else False

        def confirm_cloud(self, _button):
            if not self.confirming:
                self.confirming = True
                self.replace.set_label('Confirm replacement')
                self.replace.set_sensitive(False)
                self.ack.set_visible(True)
                self.ack.grab_focus()
            elif self.ack.get_active():
                self.finish(FIRST)

        def finish(self, result):
            if not self.finished:
                self.finished = True
                self.result = result
                self.quit()
            return True

    return SaveDialog()


def main(argv):
    try:
        params = arguments(argv)
        import gi
        gi.require_version('Gtk', '4.0')
        gi.require_version('Gdk', '4.0')
        from gi.repository import Gtk, Gdk, Gio
        if not Gtk.init_check() or Gdk.Display.get_default() is None:
            return UNAVAILABLE
    except Exception:
        return UNAVAILABLE

    # Unexpected failure after GTK initialization is not a user choice.
    try:
        app = make_dialog(Gtk, Gdk, Gio, params)
        app.run([])
    except Exception:
        return CANCEL
    return app.result


if __name__ == '__main__':
    sys.exit(main(sys.argv))
