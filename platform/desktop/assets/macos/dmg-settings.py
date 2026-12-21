# The window of Archestra.dmg, for dmgbuild (scripts/make-macos-dmg.sh): the
# app on the left, a link to /Applications on the right, and an arrow between
# them, as Mac apps come. dmgbuild writes the Finder layout
# (.DS_Store) itself, so it needs no Finder and runs on a CI runner.
#
# dmgbuild runs this file with `defines`: app, the path of Archestra.app; icon,
# the volume icon; and background, dmg-background.tiff (made from
# dmg-background.html, whose icon centres match icon_locations below).
import os.path

app = defines["app"]  # noqa: F821 (given by dmgbuild)
name = os.path.basename(app)

format = "UDZO"
filesystem = "HFS+"
files = [app]
symlinks = {"Applications": "/Applications"}
icon = defines["icon"]  # noqa: F821
# No hide_extensions: dmgbuild hides an extension with a com.apple.FinderInfo
# attribute on the app, which a signed app must not carry: codesign refuses to
# sign it ("resource fork, Finder information, or similar detritus not
# allowed") and `codesign --verify --strict` rejects it once signed. Finder
# hides ".app" by default anyway.

background = defines["background"]  # noqa: F821
window_rect = ((200, 120), (640, 360))
default_view = "icon-view"
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
icon_size = 128
text_size = 13
icon_locations = {
    name: (176, 160),
    "Applications": (464, 160),
}
