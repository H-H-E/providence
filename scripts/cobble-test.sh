#!/usr/bin/env bash
# Installs verified Cobblemon 1.8.4, Kotlin for Forge 5.14.0, and CobbleDollars 2.0.0+Beta-6.1
# into ignored run-tests/cobblemon/mods/ and runs the headless NeoForge GameTest server.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p run-tests/cobblemon/mods

install_mod() {
    local file="run-tests/cobblemon/mods/$1" url="$2" sum="$3"
    if [[ ! -e "$file" ]]; then
        local tmp
        tmp=$(mktemp)
        trap 'rm -f "$tmp"' RETURN
        curl --fail --location --retry 2 "$url" -o "$tmp"
        echo "$sum  $tmp" | shasum -a 512 -c -
        mv "$tmp" "$file"
    fi
    echo "$sum  $file" | shasum -a 512 -c -
}

install_mod cobblemon-1.8.4.jar 'https://cdn.modrinth.com/data/MdwFAVRL/versions/xsVHrAsY/Cobblemon-neoforge-1.8.4%2B1.21.1.jar' \
    060579fb8ac67ddd131c9cc9076ef512cda9e66e7a584c7c82326be9ef0cbb69ce6c99ff772aa78f990dc1b771bac02f3bbba68a9c7ff68c557009c64f733d04
install_mod kotlinforforge-5.14.0.jar 'https://cdn.modrinth.com/data/ordsPcFz/versions/v0NdfFtE/kotlinforforge-5.14.0-all.jar' \
    d57d343ec737e4f2eef21a5e06a946b68c5694db4bc379f39e241a153ef134bb1d40c5871a0ba5e6379cde9dc8b5993945092807503fd22a21c9c3036c47f913
install_mod cobbledollars-2.0.0-beta6.1.jar 'https://cdn.modrinth.com/data/s7N7AsqL/versions/Iqiqjfsi/CobbleDollars-neoforge-2.0.0%2BBeta-6.1%2B1.21.1.jar' \
    1e1b37de91b9aab4df3dcd92093ef2a35a4081841407d70725e0f455694558b39b9b84f3746509c04b3894c0d674d9ac723a0fe8c08b7bf5ea2501777ce0c219

if [[ "${1:-}" == "--fetch-only" ]]; then
    exit 0
fi

./gradlew runGameTestServer -PrequireCobblemon=true "$@"
