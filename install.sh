#!/usr/bin/env bash
# Compiles schemas and installs the extension for the current user.
set -euo pipefail
cd "$(dirname "$0")"

UUID="gitlab-mr-pipelines@salehmollazadeh"
DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

glib-compile-schemas --strict schemas

mkdir -p "$DEST"
rm -rf "${DEST:?}"/*
cp -r metadata.json extension.js prefs.js stylesheet.css lib schemas icons "$DEST"/
echo "Installed to $DEST"

# make sure user extensions are allowed at all
if [ "$(gsettings get org.gnome.shell disable-user-extensions)" = "true" ]; then
    gsettings set org.gnome.shell disable-user-extensions false
    echo "Re-enabled user extensions."
fi

if gnome-extensions info "$UUID" >/dev/null 2>&1; then
    # shell already knows about it (upgrade)
    gnome-extensions enable "$UUID" 2>/dev/null || true
    echo "Enabled (reload not needed for code updates on next lock/unlock or re-login)."
else
    # newly installed: the running shell hasn't scanned it yet — arm it for
    # the next login so it comes up enabled
    CURRENT=$(gsettings get org.gnome.shell enabled-extensions)
    case "$CURRENT" in
        *"${UUID}"*) ;;
        "@as []"|"[]") gsettings set org.gnome.shell enabled-extensions "['${UUID}']" ;;
        *) gsettings set org.gnome.shell enabled-extensions "$(echo "$CURRENT" | sed "s/'\]$/', '${UUID}']/")" ;;
    esac
    echo "NOTE: GNOME Shell needs to reload to discover the new extension."
    echo "      Log out and back in (Wayland), then it will be enabled automatically."
fi
