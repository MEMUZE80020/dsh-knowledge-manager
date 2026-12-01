#!/usr/bin/env bash
# 一次把 main 推到两个站点。两个站点对图片路径的要求不同：
#   GitHub 用相对路径（同源加载，不经 camo，不会因跨站代理失败）
#   Gitee  用 release 附件的绝对地址（raw.giteeusercontent 在国内常被劫持）
# 做法：GitHub 收到工作区里的版本；Gitee 收到一个临时的改写提交后强制覆盖。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "工作区不干净，先提交再跑这个脚本" >&2
  exit 1
fi

. ~/.gitee-api.env
GITHUB_TOKEN="$(cat C:/Users/lib/github.token)"
GITEE_URL="https://memuze:${GITEE_TOKEN}@gitee.com/memuze/dsh-knowledge-manager.git"
GH_URL="https://x-access-token:${GITHUB_TOKEN}@github.com/MEMUZE80020/dsh-knowledge-manager.git"

git push "$GH_URL" main
echo "→ GitHub ok（相对路径，同源加载）"

bash scripts/build-readme.sh gitee > /tmp/README.gitee.md
cp /tmp/README.gitee.md README.md
git commit -q -am "chore(gitee): absolute screenshot URLs for the Gitee mirror"
git push -f "$GITEE_URL" main
git reset -q --hard HEAD~1
echo "→ Gitee ok（release 附件绝对地址），工作区已还原"
