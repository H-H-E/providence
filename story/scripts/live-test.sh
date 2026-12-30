#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
profile="${1:-}"
case "$profile" in
 create) items=shaft,cogwheel,belt_connector,steam_whistle;;
 cobblemon) items=oran_berry,red_apricorn,pecha_berry,sitrus_berry;;
 ars_nouveau) items=source_gem,source_jar,fire_essence,wand;;
 *) echo "Usage: bash story/scripts/live-test.sh create|cobblemon|ars_nouveau" >&2; exit 2;;
esac
[[ -f story/gse/dist/cli.js ]] || { echo "Build story/gse first" >&2; exit 1; }
[[ -d story/run-tests/storylets-$profile/mods ]] || { echo "Prepare the test profile mods first" >&2; exit 1; }
# The local GameTest client connects only to this disposable loopback server.
unset GSE_AUTH_TOKEN GSE_COOPERATION
port=$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
db=$(mktemp -d)/case.sqlite
echo "Story database: $db"
GSE_MACRO_PROVIDER=mock GSE_MICRO_PROVIDER=mock node story/gse/dist/cli.js serve --port "$port" --pack "story/packs/live/$profile.yaml" --db "$db" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..50}; do if curl -fs "http://127.0.0.1:$port/health" >/dev/null; then break; fi; sleep .2; done
curl -fs "http://127.0.0.1:$port/health"
./gradlew -p story runGameTestServer -PstoryletProfile="$profile" -PstoryletPort="$port" -PstoryletItems="$items"
node story/gse/dist/cli.js usage --db "$db"
