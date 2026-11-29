#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ ${EUID} -ne 0 ]]; then
    echo "备份必须由 root 执行" >&2
    exit 1
fi

: "${KYCHNET_BACKUP_DEST:?请设置 KYCHNET_BACKUP_DEST}"
: "${KYCHNET_BACKUP_PASSPHRASE_FILE:?请设置 KYCHNET_BACKUP_PASSPHRASE_FILE}"
backup_dest=${KYCHNET_BACKUP_DEST}
passphrase_file=${KYCHNET_BACKUP_PASSPHRASE_FILE}
retention_days=${KYCHNET_BACKUP_RETENTION_DAYS:-14}

secure_root_directory() {
    local path=$1 current permissions owner mode
    current=$(realpath -e -- "${path}")
    [[ -d ${current} ]] || return 1
    while :; do
        read -r owner permissions < <(stat -c '%u %a' -- "${current}")
        mode=$((8#${permissions}))
        [[ ${owner} == 0 && $((mode & 0022)) == 0 ]] || return 1
        [[ ${current} == / ]] && break
        current=$(dirname -- "${current}")
    done
}

[[ ${retention_days} =~ ^[0-9]+$ ]] || {
    echo "KYCHNET_BACKUP_RETENTION_DAYS 必须是整数" >&2
    exit 1
}
[[ -d ${backup_dest} && ! -L ${backup_dest} ]] || {
    echo "备份目标必须是已挂载的普通目录：${backup_dest}" >&2
    exit 1
}
[[ $(stat -c %u "${backup_dest}") == 0 ]] || {
    echo "备份目标必须由 root 所有" >&2
    exit 1
}
secure_root_directory "${backup_dest}" || {
    echo "备份目标及其父目录必须由 root 所有且组/其他用户不可写" >&2
    exit 1
}
chmod 700 "${backup_dest}"
[[ -f ${passphrase_file} && ! -L ${passphrase_file} ]] || {
    echo "备份口令文件必须是普通文件" >&2
    exit 1
}
[[ $(stat -c %u "${passphrase_file}") == 0 ]] || {
    echo "备份口令文件必须由 root 所有" >&2
    exit 1
}
secure_root_directory "$(dirname -- "${passphrase_file}")" || {
    echo "备份口令文件所在目录必须由 root 所有且组/其他用户不可写" >&2
    exit 1
}
chmod 600 "${passphrase_file}"
[[ -s ${passphrase_file} ]] || {
    echo "备份口令文件不能为空" >&2
    exit 1
}

env_file=/opt/kych-net/.env
[[ -f ${env_file} && ! -L ${env_file} ]] || {
    echo "缺少 ${env_file}" >&2
    exit 1
}
secure_root_directory /opt/kych-net || {
    echo "/opt/kych-net 必须由 root 所有且组/其他用户不可写" >&2
    exit 1
}
[[ $(stat -c %u "${env_file}") == 0 ]] || {
    echo "${env_file} 必须由 root 所有" >&2
    exit 1
}
set -a
# shellcheck disable=SC1090
source "${env_file}"
set +a
: "${DATABASE_URL:?${env_file} 中缺少 DATABASE_URL}"

for program in pg_dump tar gpg sha256sum python3; do
    command -v "${program}" >/dev/null || {
        echo "缺少命令：${program}" >&2
        exit 1
    }
done

work=$(mktemp -d /opt/kych-net/backup-tmp.XXXXXX)
cleanup() {
    rm -rf -- "${work}"
}
trap cleanup EXIT
chmod 700 "${work}"
export GNUPGHOME="${work}/gnupg"
install -d -m 700 "${GNUPGHOME}"

pg_dump --dbname="${DATABASE_URL}" --format=custom --file="${work}/database.dump"

paths=(
    opt/kych-net/.env
    opt/kych-net/kych-net
    opt/kych-net/ssh-host-keys
    opt/kych-net/content
    opt/kych-net/dist
    opt/kych-net/git-objects
    opt/kych-net/lfs
    opt/kych-net/typst-packages
    opt/kych-net/workflow-logs
    opt/kych-net/workflow-cache
    etc/default/kychnet-backup
    etc/nginx
    etc/letsencrypt
    etc/systemd/system/kych-net.service
    etc/systemd/system/kych-net-deploy.service
    etc/systemd/system/kych-net-deploy.path
    etc/systemd/system/kychnet-backup.service
    etc/systemd/system/kychnet-backup.timer
    etc/systemd/system/kychnet-firewall.service
    etc/systemd/journald.conf.d/kychnet.conf
    etc/ssh/sshd_config
    etc/ssh/sshd_config.d
    etc/nftables.d
    etc/sudoers.d/kychnet-static
    usr/local/libexec/kychnet-publish-static.py
    usr/local/sbin/kychnet-publish-static
    etc/apt/apt.conf.d/50unattended-upgrades
)
archive_paths=()
for path in "${paths[@]}"; do
    if [[ -e /${path} || -L /${path} ]]; then
        archive_paths+=("${path}")
    fi
done

stamp=$(date -u +%Y%m%dT%H%M%SZ)
filename="kychnet-${stamp}.tar.gz.gpg"
tar -C / -czf - "${archive_paths[@]}" -C "${work}" database.dump |
    gpg --batch --yes --pinentry-mode loopback --symmetric \
        --cipher-algo AES256 --compress-algo none \
        --passphrase-file "${passphrase_file}" --output - |
    python3 -c '
import os
import sys

directory = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
name = sys.argv[2].encode()
temporary = b"." + name + b"." + os.urandom(8).hex().encode() + b".part"
try:
    descriptor = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=directory,
    )
    with os.fdopen(descriptor, "wb") as output:
        while chunk := sys.stdin.buffer.read(1024 * 1024):
            output.write(chunk)
        output.flush()
        os.fsync(output.fileno())
    os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    os.unlink(temporary, dir_fd=directory)
    os.fsync(directory)
finally:
    try:
        os.unlink(temporary, dir_fd=directory)
    except FileNotFoundError:
        pass
    os.close(directory)
' "${backup_dest}" "${filename}"

find "${backup_dest}" -maxdepth 1 -type f -name 'kychnet-*.tar.gz.gpg' \
    -mtime "+${retention_days}" -delete
sha256sum "${backup_dest}/${filename}"
echo "备份完成：${backup_dest}/${filename}"
