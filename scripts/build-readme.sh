#!/usr/bin/env bash
# 生成两个站点各自的 README：
#   GitHub 用同源相对路径（不经 camo，不会因跨站代理失败）
#   Gitee  用 release 附件绝对地址（raw.giteeusercontent 在本网络证书异常）
set -euo pipefail
cd "$(dirname "$0")/.."

GITEE_BASE="https://gitee.com/memuze/dsh-knowledge-manager/releases/download/v0.3.7"

# 源模板里图片一律写相对路径
TEMPLATE="README.md"

gitee_conv() {
  sed -e "s|](docs/screenshots/entries.png)|](${GITEE_BASE}/entries.png)|g" \
      -e "s|](docs/screenshots/turn-card.png)|](${GITEE_BASE}/turn-card.png)|g" "$TEMPLATE"
}

case "${1:-}" in
  gitee)
    gitee_conv > /tmp/README.gitee.md
    echo "/tmp/README.gitee.md"
    ;;
  github)
    echo "$TEMPLATE"
    ;;
  *)
    echo "usage: $0 {github|gitee}" >&2
    exit 2
    ;;
esac
