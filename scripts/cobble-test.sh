#!/usr/bin/env bash
# Run in a development checkout. Dependency jars stay in ignored run-tests/combined/mods/.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p run-tests/combined/mods
install_mod() {
    local file=run-tests/combined/mods/$1 url=$2 sum=$3
    if [[ ! -e "$file" ]]; then
        local tmp
        tmp=$(mktemp)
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
install_mod rctapi-neoforge-1.21.1-0.16.2-beta.jar 'https://cdn.modrinth.com/data/rctapi/versions/mYGAO3MT/rctapi-neoforge-1.21.1-0.16.2-beta.jar' \
    fafb1500420736a2822664c4b851fa987533724f126e9cafaa02278ed0ce7b8750c1543929ed0563eefcf6e9e580e661adf719e7c715eacae216af2c54e85111
install_mod architectury-13.0.12-neoforge.jar 'https://cdn.modrinth.com/data/lhGA9TYQ/versions/xGfBrBzj/architectury-13.0.12-neoforge.jar' \
    286127f99708d1e2723e1dcc9104ebcab258f04db92040fc2394e5b7faf36d731ef3b84e592d94ec0d0f7f899eca84f806b1e012223da4894d4d8af5030ffe0f
PROVIDENCE_STACK=combined bash scripts/create-test.sh -PrequireCobblemon=true "$@"
