#!/bin/bash
set -euo pipefail

metadata_url=http://169.254.169.254/latest
curl_options=(--fail --silent --show-error --noproxy '*' --connect-timeout 2 --max-time 10 --retry 5 --retry-connrefused)
token=$(curl "${curl_options[@]}" --request PUT --header 'X-aws-ec2-metadata-token-ttl-seconds: 60' "$metadata_url/api/token")
user_data=$(curl "${curl_options[@]}" --header "X-aws-ec2-metadata-token: $token" "$metadata_url/user-data")
if ! grep -Fxq '# Workspace account configuration' <<< "$user_data"; then
    echo 'Workspace account configuration is missing from EC2 user data.' >&2
    exit 1
fi
accounts=$(sed -n 's/^# workspace-user //p' <<< "$user_data")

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
