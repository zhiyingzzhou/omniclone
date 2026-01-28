#!/usr/bin/env bash
set -euo pipefail

version="${1:-}"
if [[ -z "$version" ]]; then
  version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("package.json","utf8")).version)')"
fi

npm run build

artifact="omniclone-v${version}-chrome.zip"
rm -f "$artifact"

(cd dist && zip -r "../$artifact" . -x "*.DS_Store" -x "__MACOSX/*" -x "*/__MACOSX/*" -x "._*" -x "*/._*")

echo "OK: $artifact"

