sudoers=$(mktemp /etc/sudoers.d/.workspace-users.XXXXXX)
trap 'rm -f "$sudoers"' EXIT

while IFS=' ' read -r username public_key; do
    [[ -n "$username" ]] || continue
    if [[ ! "$username" =~ ^[a-z_][a-z0-9_-]*$ || -z "$public_key" ]]; then
        echo "Invalid workspace account entry: $username" >&2
        exit 1
    fi

    if ! id -u "$username" >/dev/null 2>&1; then
        useradd -m -s /bin/bash "$username"
    fi
    if getent group workspace-data >/dev/null; then
        usermod -a -G workspace-data "$username"
    fi

    runuser -u "$username" -- /bin/bash -e -c '
        umask 077
        mkdir -p "$HOME/.ssh"
        chmod 0700 "$HOME/.ssh"
        keys="$HOME/.ssh/authorized_keys"
        touch "$keys"
        chmod 0600 "$keys"
        grep -Fqx -- "$1" "$keys" || printf "\n%s\n" "$1" >> "$keys"
    ' workspace-key "$public_key"

    printf '%s ALL=(ALL:ALL) NOPASSWD: ALL\n' "$username" >> "$sudoers"
done <<< "$accounts"

chmod 0440 "$sudoers"
visudo -cf "$sudoers"
mv -f "$sudoers" /etc/sudoers.d/99-workspace-users
