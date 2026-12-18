#!/bin/sh
set -eu

RELEASES_URL="${PHANTOM_RELEASES_URL:-https://github.com/connortessaro/phantom-cli/releases}"
INSTALL_DIR="${PHANTOM_INSTALL_DIR:-$HOME/.local/bin}"
INSTALL_DIR="${INSTALL_DIR%/}"
VERSION="${PHANTOM_VERSION:-latest}"

fail() {
  echo "phantom install: $1" >&2
  exit 1
}

case "$(uname -s)" in
  Darwin) system=darwin ;;
  Linux) system=linux ;;
  *) fail "no build for $(uname -s)." ;;
esac

case "$(uname -m)" in
  arm64 | aarch64) cpu=arm64 ;;
  x86_64 | amd64) cpu=x64 ;;
  *) fail "no build for the $(uname -m) processor." ;;
esac

if [ "$system" = darwin ] && [ "$cpu" = x64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
  cpu=arm64
fi

if [ "$system" = linux ]; then
  if ldd --version 2>&1 | grep -qi musl; then
    fail "this Linux uses musl (Alpine, for example), and phantom needs glibc 2.34 or newer."
  fi
  glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc //p')"
  if [ -n "$glibc" ]; then
    major="${glibc%%.*}"
    minor="${glibc#*.}"
    minor="${minor%%.*}"
    if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 34 ]; }; then
      fail "this Linux has glibc $glibc, and phantom needs glibc 2.34 or newer."
    fi
  fi
fi

case "$RELEASES_URL" in
  https://*) secure="--proto =https --tlsv1.2" ;;
  *) secure="" ;;
esac

command -v curl >/dev/null 2>&1 || fail "curl is not installed."
command -v tar >/dev/null 2>&1 || fail "tar is not installed."
command -v openssl >/dev/null 2>&1 || fail "openssl is not installed, and it checks the download."

work=""
staged=""
cleanup() {
  [ -z "$work" ] || rm -rf "$work"
  [ -z "$staged" ] || rm -f "$staged"
}
trap cleanup EXIT

work="$(mktemp -d)"

if [ "$VERSION" = "latest" ]; then
  release_url="$RELEASES_URL/latest/download"
else
  release_url="$RELEASES_URL/download/$VERSION"
fi
release_platform="$system"
[ "$system" = darwin ] && release_platform=macos
tarball_name="phantom-$release_platform-$cpu.tar.gz"
tarball_url="$release_url/$tarball_name"
sums_url="$release_url/SHA256SUMS"

curl -fsSL $secure "$sums_url" -o "$work/SHA256SUMS" || fail "could not read $sums_url. Is version $VERSION released?"
curl -fsSL $secure "$tarball_url" -o "$work/package.tgz" || fail "could not download $tarball_url."

wanted="$(grep " $tarball_name\$" "$work/SHA256SUMS" | head -n 1 | cut -d ' ' -f 1)"
case "$wanted" in
  ''|*[!0-9a-f]*) fail "the release lists no SHA-256 checksum for $tarball_name, so nothing was installed." ;;
esac
[ "${#wanted}" -eq 64 ] || fail "the release's checksum for $tarball_name is not a SHA-256 checksum, so nothing was installed."
actual="$(openssl dgst -sha256 "$work/package.tgz" | awk '{print $NF}')"
[ "$wanted" = "$actual" ] || fail "the download does not match the release's checksum, so nothing was installed."

tar -xzOf "$work/package.tgz" phantom > "$work/phantom" || fail "the download has no phantom file."
chmod 755 "$work/phantom"

mkdir -p "$INSTALL_DIR"
staged="$(mktemp "$INSTALL_DIR/.phantom.XXXXXX")"
cp "$work/phantom" "$staged"
chmod 755 "$staged"
installed_version="$("$staged" --version 2>/dev/null || true)"
[ -n "$installed_version" ] || fail "the downloaded file could not run on this computer, so nothing was installed."
mv -f "$staged" "$INSTALL_DIR/phantom"

echo "phantom $installed_version is installed at $INSTALL_DIR/phantom"

add_to_path() {
  case "${SHELL:-}" in
    */zsh)
      startup_file="${ZDOTDIR:-$HOME}/.zshrc"
      line="export PATH=\"$INSTALL_DIR:\$PATH\""
      ;;
    */bash)
      if [ "$system" = darwin ]; then startup_file="$HOME/.bash_profile"; else startup_file="$HOME/.bashrc"; fi
      line="export PATH=\"$INSTALL_DIR:\$PATH\""
      ;;
    */fish)
      startup_file="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/phantom.fish"
      line="fish_add_path \"$INSTALL_DIR\""
      ;;
    *) return 1 ;;
  esac
  mkdir -p "$(dirname "$startup_file")" 2>/dev/null || return 1
  if ! grep -qsxF "$line" "$startup_file"; then
    printf '\n# PHANTOM CLI\n%s\n' "$line" >> "$startup_file" 2>/dev/null || return 1
  fi
  echo "$INSTALL_DIR is on your PATH through $startup_file."
  echo "Open a new terminal, then run: phantom"
}

active="$(command -v phantom 2>/dev/null || true)"
if [ -n "$active" ] && [ "$active" -ef "$INSTALL_DIR/phantom" ]; then
  :
elif [ -n "$active" ]; then
  echo "$active comes first on your PATH, so it runs when you type phantom, and not the one just installed."
  if [ "$active" = "$HOME/.phantom/bin/phantom" ]; then
    echo "That is the phantom the old installer made. Remove it with: rm -rf ~/.phantom"
  fi
  echo "Or put $INSTALL_DIR first:"
  echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
elif ! add_to_path; then
  echo "$INSTALL_DIR is not on your PATH. Add it with:"
  echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
fi
