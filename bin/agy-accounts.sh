#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-2.0-or-later
#
# Keep several Google Antigravity CLI (agy) accounts side by side, by running
# each one in a bubblewrap sandbox with its own private home directory.
#
# Inside the sandbox:
#  - $HOME is the account's own directory, so logins, settings and history
#    never mix, wherever below $HOME agy decides to store them
#  - the current directory is shared read-write, as the project to work on
#  - paths listed in the account's "shares" file are shared as well
#  - the system (/usr, /etc, ...) is read-only and the network is shared
#  - the D-Bus session bus is absent, because the desktop keyring behind it
#    would otherwise be common to all accounts
#
# Mounting something below the private $HOME leaves an empty file or directory
# behind as its mount point. These are harmless.
#
# This requires agy to be installed on the host:
#  curl -fsSL https://antigravity.google/cli/install.sh | bash
# The sandbox sees that copy read-only, so update it from the host too.

set -euo pipefail

prog=$(basename "$0")

die() {
    echo "$prog: $*" >&2
    exit 1
}

usage() {
    cat <<EOF
Usage: $prog COMMAND

  add [--keyring] NAME     Create an account; the first one becomes the default
  list                     List accounts, marking the default with *
  use NAME                 Set the default account
  run [-a NAME] [ARG...]   Run agy in the current directory
  shell [-a NAME]          Open a shell in the account's sandbox
  shares NAME              Edit the list of extra paths shared with the account
  remove [-f] NAME         Delete an account and everything stored in it

--keyring gives the account a private gnome-keyring. Use it if agy does not
stay logged in without one.

Environment:
  AGY_BIN             agy executable to use (default: found in PATH)
  AGY_ACCOUNTS_DIR    where accounts are stored
                      (default: \${XDG_DATA_HOME:-~/.local/share}/agy-accounts)
EOF
}

[ -n "${HOME:-}" ] || die "HOME is not set"

# Resolve symlinks (/home is one on some systems), so paths can be compared
home=$(realpath -- "$HOME")
data=$(realpath -m -- "${AGY_ACCOUNTS_DIR:-${XDG_DATA_HOME:-$home/.local/share}/agy-accounts}")

check_name() {
    [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
        die "invalid account name '$1' (use letters, digits, '.', '_' and '-')"
}

require_account() {
    check_name "$1"
    [ -d "$data/accounts/$1/home" ] ||
        die "no such account '$1' (create it with: $prog add $1)"
}

default_account() {
    if [ -f "$data/default" ]; then
        cat "$data/default"
    fi
}

# is_within PATH DIR: true if PATH is DIR or something below it
is_within() {
    [ "$2" = / ] || [ "$1" = "$2" ] || [[ $1 == "$2"/* ]]
}

# Refuse to share anything that would undo the separation between accounts
check_share() {
    local path
    path=$(realpath -m -- "$1")

    if is_within "$home" "$path"; then
        die "refusing to share '$1': it contains your home directory"
    fi
    if is_within "$data" "$path" || is_within "$path" "$data"; then
        die "refusing to share '$1': it overlaps the account storage in $data"
    fi
}

# enter ACCOUNT COMMAND [ARG...]: replace this process with a sandboxed COMMAND
enter() {
    local name=$1
    shift
    local dir="$data/accounts/$name"
    local project agy target path mode opt uid
    local -a args=() cmd=("$@")

    uid=$(id -u)
    command -v bwrap >/dev/null || die "bwrap not found"

    project=$(pwd -P)
    if is_within "$home" "$project"; then
        die "run this from a project directory, not from $project"
    fi
    check_share "$project"

    agy=${AGY_BIN:-$(command -v agy || true)}
    [ -n "$agy" ] || die "agy not found; install it or set AGY_BIN"
    agy=$(realpath -- "$agy")
    [ -x "$agy" ] || die "$agy is not executable"

    # Read-only operating system
    args+=(--ro-bind /usr /usr --ro-bind /etc /etc)
    for path in /bin /sbin /lib /lib32 /lib64 /libx32; do
        if [ -L "$path" ]; then
            args+=(--symlink "$(readlink "$path")" "$path")
        else
            args+=(--ro-bind-try "$path" "$path")
        fi
    done
    args+=(
        --ro-bind-try /opt /opt
        --ro-bind-try /nix /nix
        --ro-bind-try /run/current-system /run/current-system
        --proc /proc
        --dev /dev
        --perms 1777 --tmpfs /tmp
        --symlink ../tmp /var/tmp
        --perms 0700 --dir "/run/user/$uid"
    )

    # resolv.conf is often a symlink into /run, which is not shared
    target=$(realpath -m -- /etc/resolv.conf)
    if ! is_within "$target" /etc; then
        args+=(--ro-bind-try "$target" "$target")
    fi

    # Private home, then whatever is shared on top of it
    args+=(
        --bind "$dir/home" "$home"
        --ro-bind "$agy" "$home/.local/bin/agy"
    )
    if [ -f "$dir/shares" ]; then
        while read -r mode path || [ -n "$mode" ]; do
            case "$mode" in
                ('' | '#'*) continue ;;
                (ro) opt=--ro-bind-try ;;
                (rw) opt=--bind-try ;;
                (*) die "$dir/shares: expected 'ro PATH' or 'rw PATH', got '$mode $path'" ;;
            esac
            if [[ $path == '~/'* ]]; then
                path="$home/${path:2}"
            fi
            [[ $path == /* ]] || die "$dir/shares: '$path' is not an absolute path"
            check_share "$path"
            args+=("$opt" "$path" "$path")
        done < "$dir/shares"
    fi
    args+=(--bind "$project" "$project" --chdir "$project")

    args+=(
        --setenv HOME "$home"
        --setenv PATH "$home/.local/bin:$PATH"
        --setenv XDG_RUNTIME_DIR "/run/user/$uid"
        --setenv AGY_ACCOUNT "$name"
        # There is no browser in here. Make xdg-open fail right away, so that
        # agy can fall back to showing the login URL.
        --setenv BROWSER false
    )
    # Variables that refer to things outside the sandbox, or that would apply
    # the same credentials to every account
    for path in \
        DBUS_SESSION_BUS_ADDRESS DISPLAY WAYLAND_DISPLAY \
        XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME \
        GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS
    do
        args+=(--unsetenv "$path")
    done

    # The network stays shared: agy needs it, and the login may redirect the
    # host's browser to a port on localhost.
    args+=(
        --unshare-user
        --unshare-pid
        --unshare-ipc
        --unshare-uts
        --unshare-cgroup-try
        --die-with-parent
    )

    # --new-session would break window resizing and job control, so rely on
    # the kernel to block TIOCSTI instead (see CVE-2017-5226)
    if [ -t 0 ] &&
        [ "$(cat /proc/sys/dev/tty/legacy_tiocsti 2>/dev/null || echo 1)" != 0 ]
    then
        echo "$prog: warning: this kernel lets sandboxed programs type into your terminal;" >&2
        echo "$prog: if supported, fix with: sudo sysctl dev.tty.legacy_tiocsti=0" >&2
    fi

    if [ -e "$dir/keyring" ]; then
        command -v dbus-run-session >/dev/null || die "dbus-run-session not found"
        command -v gnome-keyring-daemon >/dev/null || die "gnome-keyring-daemon not found"
        # The keyring has a fixed password: like a plain token file, it is
        # protected by the permissions of the account directory.
        # shellcheck disable=SC2016
        cmd=(
            dbus-run-session -- sh -c
            'echo | gnome-keyring-daemon --unlock --components=secrets >/dev/null; exec "$@"'
            sh "${cmd[@]}"
        )
    fi

    exec bwrap "${args[@]}" -- "${cmd[@]}"
}

cmd_add() {
    local keyring=
    if [ "${1:-}" = --keyring ]; then
        keyring=yes
        shift
    fi
    [ $# -eq 1 ] || die "usage: $prog add [--keyring] NAME"
    check_name "$1"

    local dir="$data/accounts/$1"
    [ ! -e "$dir" ] || die "account '$1' already exists"

    # Everything in here is private to the user
    umask 077
    mkdir -p "$dir/home"
    if [ -n "$keyring" ]; then
        touch "$dir/keyring"
    fi
    cat > "$dir/shares" <<'EOF'
# Extra host paths to share with this account, one per line:
#   ro PATH    read-only
#   rw PATH    read-write
# PATH is absolute or starts with ~/. Paths that don't exist are skipped.
ro ~/.gitconfig
ro ~/.config/git
EOF
    if [ -z "$(default_account)" ]; then
        printf '%s\n' "$1" > "$data/default"
    fi

    echo "Created account '$1'. To log in, go to a project directory and run:"
    echo "  $prog run -a $1"
}

cmd_list() {
    local dir name mark default
    default=$(default_account)

    for dir in "$data"/accounts/*/; do
        [ -d "$dir" ] || continue
        name=$(basename "$dir")
        mark=' '
        if [ "$name" = "$default" ]; then
            mark='*'
        fi
        printf '%s %s\n' "$mark" "$name"
    done
}

cmd_use() {
    [ $# -eq 1 ] || die "usage: $prog use NAME"
    require_account "$1"
    printf '%s\n' "$1" > "$data/default"
}

# start COMMAND [-a NAME] [ARG...]
start() {
    local program=$1 name
    shift

    if [ "${1:-}" = -a ]; then
        [ $# -ge 2 ] || die "-a takes an account name"
        name=$2
        shift 2
    else
        name=$(default_account)
        [ -n "$name" ] || die "no default account (see: $prog --help)"
    fi

    require_account "$name"
    enter "$name" "$program" "$@"
}

cmd_shares() {
    [ $# -eq 1 ] || die "usage: $prog shares NAME"
    require_account "$1"
    # Unquoted on purpose: EDITOR may contain arguments
    # shellcheck disable=SC2086
    exec ${VISUAL:-${EDITOR:-vi}} "$data/accounts/$1/shares"
}

cmd_remove() {
    local force= reply=
    if [ "${1:-}" = -f ]; then
        force=yes
        shift
    fi
    [ $# -eq 1 ] || die "usage: $prog remove [-f] NAME"
    require_account "$1"

    local dir="$data/accounts/$1"
    if [ -z "$force" ]; then
        read -r -p "Delete account '$1' and all its data in $dir? [y/N] " reply || true
        [[ $reply == [yY] ]] || die "cancelled"
    fi

    # Some tools leave read-only directories in their caches
    chmod -R u+rwX -- "$dir"
    rm -rf -- "$dir"
    if [ "$(default_account)" = "$1" ]; then
        rm -f -- "$data/default"
    fi
}

command=${1:-}
[ $# -eq 0 ] || shift

case "$command" in
    (add) cmd_add "$@" ;;
    (list) cmd_list ;;
    (use) cmd_use "$@" ;;
    (run) start agy "$@" ;;
    (shell) start bash "$@" ;;
    (shares) cmd_shares "$@" ;;
    (remove) cmd_remove "$@" ;;
    (-h | --help | help) usage ;;
    ('') usage >&2; exit 2 ;;
    (*) die "unknown command '$command' (see: $prog --help)" ;;
esac

# vim:set sw=4 sts=4 et:
