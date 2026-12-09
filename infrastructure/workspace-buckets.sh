#!/bin/bash
set -euo pipefail

metadata_url=http://169.254.169.254/latest
curl_options=(--fail --silent --show-error --noproxy '*' --connect-timeout 2 --max-time 10 --retry 5 --retry-connrefused)
token=$(curl "${curl_options[@]}" --request PUT --header 'X-aws-ec2-metadata-token-ttl-seconds: 60' "$metadata_url/api/token")
user_data=$(curl "${curl_options[@]}" --header "X-aws-ec2-metadata-token: $token" "$metadata_url/user-data")
if ! grep -Fxq '# Workspace bucket configuration' <<< "$user_data"; then
    echo 'Workspace bucket configuration is missing from EC2 user data.' >&2
    exit 1
fi
buckets=$(sed -n 's/^# workspace-bucket //p' <<< "$user_data")

work_dir=$(mktemp -d /etc/.workspace-mounts.XXXXXX)
trap 'rm -rf "$work_dir"' EXIT
fstab=/etc/fstab
next_fstab=$work_dir/fstab
desired_mounts=$work_dir/desired-mounts
: > "$desired_mounts"
cp -p -- "$fstab" "$next_fstab"

awk '!($3 == "mount-s3" && $4 ~ /(^|,)x-workspace-bucket(,|$)/)' "$fstab" > "$next_fstab"

if [[ -n "$buckets" ]]; then
    groupadd -f workspace-data
    data_gid=$(getent group workspace-data | cut -d: -f3)
    command -v mount-s3 >/dev/null || dnf install -y mount-s3

    while read -r access bucket extra; do
        if [[ ! "$bucket" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || -n "$extra" ]]; then
            echo "Invalid workspace bucket name: $bucket" >&2
            exit 1
        fi
        case "$access" in
            read-only) access_options=ro,file-mode=0440,dir-mode=0550 ;;
            read-write) access_options=rw,file-mode=0660,dir-mode=0770,allow-overwrite,allow-delete ;;
            *) echo "Invalid access mode for workspace bucket $bucket: $access" >&2; exit 1 ;;
        esac
        target=/data/$bucket
        if awk -v target="$target" '$1 !~ /^#/ && $2 == target {found = 1} END {exit !found}' "$next_fstab"; then
            echo "Duplicate or conflicting fstab entry for $target" >&2
            exit 1
        fi
        mkdir -p -- "$target"
        # Wait for this hook to read the deployment's current configuration before mounting.
        options="noauto,_netdev,nosuid,nodev,nofail,allow-other,gid=$data_gid,$access_options,x-workspace-bucket"
        printf 's3://%s/ %s mount-s3 %s 0 0\n' "$bucket" "$target" "$options" >> "$next_fstab"
        printf '%s\n' "$target" >> "$desired_mounts"
    done <<< "$buckets"
fi

mv -f -- "$next_fstab" "$fstab"
systemctl daemon-reload

mount_status=0
while IFS= read -r target; do
    if ! mountpoint -q -- "$target"; then
        for attempt in 1 2 3; do
            if mount -- "$target" && mountpoint -q -- "$target"; then
                break
            fi
            if [[ "$attempt" == 3 ]]; then
                echo "Could not mount workspace bucket at $target" >&2
                mount_status=1
            else
                sleep 3
            fi
        done
    fi
done < "$desired_mounts"
exit "$mount_status"
