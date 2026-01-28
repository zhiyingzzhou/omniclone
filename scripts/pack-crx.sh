#!/usr/bin/env bash
set -euo pipefail

version="${1:-}"
if [[ -z "$version" ]]; then
  version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("package.json","utf8")).version)')"
fi

key_path="${CRX_KEY_PATH:-omniclone.pem}"

npm run build

artifact="omniclone-v${version}-chrome.crx"
rm -f "$artifact"

# 说明：
# - 会在 key_path 不存在时生成私钥（用于签名 CRX），请勿提交到 Git。
# - 在 Chrome 上从 GitHub 直接安装 CRX 可能会被限制；更推荐通过 Chrome Web Store 发布。
./node_modules/.bin/crx3 -p "$key_path" -o "$artifact" dist

echo "OK: $artifact"
echo "Key: $key_path"

