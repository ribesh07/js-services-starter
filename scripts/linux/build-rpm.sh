#!/usr/bin/env bash
# Build the Fedora / RHEL .rpm from release/linux-unpacked using the system rpmbuild.
#
# Why: electron-builder 24 packs RPMs with a bundled fpm 1.9.3, which fails on
# RPM >= 4.20 (Fedora 41+, RPM 6 on Fedora 44) with "File not found: .../BUILDROOT/...".
# This script does the same job with a plain spec file.
#
# Usage (from the project root):  npm run build:linux:rpm
#   (runs "electron-builder --linux dir" first, then this script)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

command -v rpmbuild >/dev/null || { echo "rpmbuild not found. Install it with: sudo dnf install rpm-build" >&2; exit 1; }

pkg() { node -p "require('./package.json')$1"; }
NAME="$(pkg .name)"
VERSION="$(pkg .version)"
PRODUCT="$(pkg .build.productName)"
DESCRIPTION="$(pkg .description)"
VENDOR="$(pkg ".build.linux.maintainer || require('./package.json').author")"
APPID="$(pkg .build.appId)"

UNPACKED="$ROOT/release/linux-unpacked"
[ -x "$UNPACKED/$NAME" ] || { echo "Missing $UNPACKED/$NAME. Run: npx electron-builder --linux dir" >&2; exit 1; }

INSTALL_DIR="/opt/$PRODUCT"
TOP="$(mktemp -d)"
trap 'rm -rf "$TOP"' EXIT
mkdir -p "$TOP"/{SPECS,SOURCES,RPMS}

cat > "$TOP/SOURCES/$NAME.desktop" <<EOF
[Desktop Entry]
Name=$PRODUCT
Comment=$DESCRIPTION
Exec="$INSTALL_DIR/$NAME" %U
Terminal=false
Type=Application
Icon=$NAME
StartupWMClass=$PRODUCT
Categories=Utility;
X-AppId=$APPID
EOF

cat > "$TOP/SPECS/$NAME.spec" <<EOF
%global debug_package %{nil}
%global __os_install_post %{nil}
%global _build_id_links none

Name:           $NAME
Version:        $VERSION
Release:        1
Summary:        $DESCRIPTION
License:        MIT
Vendor:         $VENDOR
URL:            https://github.com/ribesh07/js-services-starter
BuildArch:      x86_64
AutoReqProv:    no
Requires:       gtk3, libnotify, nss, libXScrnSaver, libXtst, xdg-utils, at-spi2-core, libuuid

%description
$DESCRIPTION

%install
mkdir -p "%{buildroot}$INSTALL_DIR" %{buildroot}%{_datadir}/applications %{buildroot}%{_datadir}/icons/hicolor/512x512/apps
cp -a "$UNPACKED/." "%{buildroot}$INSTALL_DIR/"
install -m 0644 "$TOP/SOURCES/$NAME.desktop" %{buildroot}%{_datadir}/applications/$NAME.desktop
install -m 0644 "$ROOT/assets/icon.png" %{buildroot}%{_datadir}/icons/hicolor/512x512/apps/$NAME.png

%post
ln -sf "$INSTALL_DIR/$NAME" /usr/bin/$NAME
chmod 4755 "$INSTALL_DIR/chrome-sandbox" || true
update-desktop-database %{_datadir}/applications >/dev/null 2>&1 || true
gtk-update-icon-cache -q %{_datadir}/icons/hicolor >/dev/null 2>&1 || true

%postun
if [ "\$1" = 0 ]; then
  rm -f /usr/bin/$NAME
fi
update-desktop-database %{_datadir}/applications >/dev/null 2>&1 || true

%files
"$INSTALL_DIR"
%{_datadir}/applications/$NAME.desktop
%{_datadir}/icons/hicolor/512x512/apps/$NAME.png
EOF

rpmbuild -bb --define "_topdir $TOP" "$TOP/SPECS/$NAME.spec"

OUT="$ROOT/release/$NAME-$VERSION.x86_64.rpm"
cp "$TOP"/RPMS/x86_64/*.rpm "$OUT"
echo "Built: $OUT"
