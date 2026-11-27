#!/bin/sh
# Release VERSION: signed commit of the working tree, zip from that commit,
# manifest entry with the zip's hash, signed tag, GitHub release, signed
# manifest commit, push. Usage: dev/scripts/release.sh 0.1.2 "notes"
set -eu
cd "$(dirname "$0")/../.."
v="$1"; notes="${2:-Nostr Join v$v}"
[ "$(python3 -c "import json;print(json.load(open('config.json'))['version'])")" = "$v" ] || { echo "config.json version is not $v" >&2; exit 1; }
git add -A config.json README.md LICENSE description.md DESIGN.md dev wasm ui static storage worker .gitignore
git commit -S -m "Nostr Join v$v"
commit="$(git rev-parse HEAD)"
sh dev/scripts/package.sh "dist/nostrjoin-v$v.zip" "$commit" >/dev/null
hash="$(shasum -a 256 "dist/nostrjoin-v$v.zip" | cut -d' ' -f1)"
python3 - "$v" "$hash" <<'PY'
import json, sys
v, h = sys.argv[1], sys.argv[2]
m = json.load(open('manifest.json'))
e = dict(m['extensions'][-1])
base = 'https://github.com/alru78/nostrjoin'
e.update(version=v, hash=h,
         archive=f'{base}/releases/download/v{v}/nostrjoin-v{v}.zip',
         details_link=f'https://raw.githubusercontent.com/alru78/nostrjoin/v{v}/config.json',
         html_url=f'{base}/releases/tag/v{v}')
m['extensions'] = [x for x in m['extensions'] if x['version'] != v] + [e]
json.dump(m, open('manifest.json', 'w'), indent=2)
open('manifest.json', 'a').write('\n')
PY
git tag -s "v$v" "$commit" -m "Nostr Join v$v"
git push origin HEAD "v$v"
gh release create "v$v" "dist/nostrjoin-v$v.zip" --verify-tag --title "Nostr Join v$v" --notes "$notes"
git add manifest.json
git commit -S -m "Manifest: add v$v"
git push
echo "released v$v  zip sha256 $hash"
