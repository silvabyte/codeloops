#!/bin/sh
# Install the codeloops CLI from GitHub Releases.
#
#   curl -fsSL https://codeloops.ai/install.sh | sh
#
# What it does, and refuses to do:
# - Picks the build for this OS and CPU (macOS arm64/x64, Linux x64/arm64).
#   Anything else stops with "no build for this platform"; it never builds
#   from source.
# - Downloads the archive and SHA256SUMS.txt over HTTPS and verifies the
#   checksum. A missing tool, a missing entry, or a mismatch stops the install
#   (fail closed).
# - Accepts an archive only if it holds exactly one regular file, `codeloops`.
# - Installs to $CODELOOPS_HOME/bin/codeloops (default ~/.codeloops) with an
#   atomic rename, and links $CODELOOPS_BIN_DIR/codeloops (default
#   ~/.local/bin) to it. It never replaces a file there that is not a symlink.
# - Runs `codeloops --version` as a smoke test.
#
# Environment:
#   CODELOOPS_VERSION       release to install, like 0.6.0 (default: latest)
#   CODELOOPS_HOME          install root (default: ~/.codeloops)
#   CODELOOPS_BIN_DIR       where the codeloops link goes (default: ~/.local/bin)
#   CODELOOPS_DOWNLOAD_URL  base URL holding the release assets (for mirrors and tests)
set -eu

REPO="https://github.com/silvabyte/codeloops"

say() { printf '%s\n' "codeloops-install: $*" >&2; }
die() {
	say "error: $*"
	exit 1
}

need() { command -v "$1" >/dev/null 2>&1 || die "needs $1"; }

target() {
	os=$(uname -s)
	arch=$(uname -m)
	case "$os" in
	Darwin) os=darwin ;;
	Linux) os=linux ;;
	*) die "no build for this platform ($os $arch). Supported: macOS arm64/x64, Linux x64/arm64." ;;
	esac
	case "$arch" in
	arm64 | aarch64) arch=arm64 ;;
	x86_64 | amd64) arch=x64 ;;
	*) die "no build for this platform ($os $arch). Supported: macOS arm64/x64, Linux x64/arm64." ;;
	esac
	printf '%s-%s' "$os" "$arch"
}

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d ' ' -f 1
	else
		die "needs sha256sum or shasum to verify the download"
	fi
}

download() {
	curl --proto '=https,file' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 -o "$2" "$1" || die "download failed: $1"
}

main() {
	need curl
	need tar
	need uname

	platform=$(target)
	asset="codeloops-$platform.tar.gz"
	version="${CODELOOPS_VERSION:-latest}"
	version="${version#v}"
	if [ -n "${CODELOOPS_DOWNLOAD_URL:-}" ]; then
		base="${CODELOOPS_DOWNLOAD_URL%/}"
	elif [ "$version" = latest ]; then
		base="$REPO/releases/latest/download"
	else
		base="$REPO/releases/download/v$version"
	fi
	home="${CODELOOPS_HOME:-$HOME/.codeloops}"
	bindir="${CODELOOPS_BIN_DIR:-$HOME/.local/bin}"
	link="$bindir/codeloops"

	if [ -e "$link" ] && [ ! -L "$link" ]; then
		die "$link exists and is not a symlink; move it away or set CODELOOPS_BIN_DIR"
	fi

	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT INT TERM

	say "downloading $asset ($version)"
	download "$base/$asset" "$tmp/$asset"
	download "$base/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt"

	expected=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS.txt")
	[ -n "$expected" ] || die "SHA256SUMS.txt has no entry for $asset"
	actual=$(sha256 "$tmp/$asset")
	[ "$expected" = "$actual" ] || die "checksum mismatch for $asset (expected $expected, got $actual)"
	say "checksum ok"

	members=$(tar -tzf "$tmp/$asset") || die "$asset is not a valid archive"
	[ "$members" = codeloops ] || die "$asset must hold exactly one file named codeloops"
	mkdir "$tmp/x"
	tar -xzf "$tmp/$asset" -C "$tmp/x"
	[ -f "$tmp/x/codeloops" ] && [ ! -L "$tmp/x/codeloops" ] || die "$asset must hold a regular file named codeloops"
	chmod 755 "$tmp/x/codeloops"

	mkdir -p "$home/bin" "$bindir"
	# Stage next to the destination so the final rename is atomic.
	cp "$tmp/x/codeloops" "$home/bin/.codeloops.new"
	mv -f "$home/bin/.codeloops.new" "$home/bin/codeloops"
	ln -sfn "$home/bin/codeloops" "$link"

	installed=$("$link" --version) || die "installed binary did not run: $link --version"
	say "installed codeloops $installed at $home/bin/codeloops, linked from $link"

	case ":$PATH:" in
	*":$bindir:"*) ;;
	*) say "add $bindir to your PATH: export PATH=\"$bindir:\$PATH\"" ;;
	esac
	say "next: codeloops connect --tenant <your tenant> --user <you> --agent <agent name>"
}

main "$@"
