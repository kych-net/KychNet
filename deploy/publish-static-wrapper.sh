#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 0 ]]; then
    echo "发布包装器不接受参数；请通过标准输入传入目标和暂存目录" >&2
    exit 64
fi

IFS= read -r target
IFS= read -r release

if [[ ${target} == /opt/kych-admin && ${release} =~ ^/opt/kych-releases/admin-[A-Za-z0-9._-]+$ ]]; then
    exec /usr/bin/python3 /usr/local/libexec/kychnet-publish-static.py "${target}" "${release}"
fi
if [[ ${target} == /opt/kych-editor && ${release} =~ ^/opt/kych-releases/editor-[A-Za-z0-9._-]+$ ]]; then
    exec /usr/bin/python3 /usr/local/libexec/kychnet-publish-static.py "${target}" "${release}"
fi

echo "发布目标或暂存目录不在授权范围" >&2
exit 64
