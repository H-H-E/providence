#!/usr/bin/env bash
# Installs a verified test dependency in the local Gradle run directory only.
set -euo pipefail
cd "$(dirname "$0")/.."
mods="run-tests/${PROVIDENCE_STACK:-create}/mods"
mkdir -p "$mods"
jar="$mods/create-1.21.1-6.0.10.jar"
sum=11cc8fc049d2f67f6548c7abfada6b82a3adb5c7ca410a742de04bbca76e03862c518721b88d806f6e6d768a4d68531fdb903a85859b25d1484d550cc7bafd4b
if [[ ! -e "$jar" ]]; then
    tmp=$(mktemp)
    trap 'rm -f "$tmp"' EXIT
    curl --fail --location --retry 2 https://cdn.modrinth.com/data/LNytGWDc/versions/UjX6dr61/create-1.21.1-6.0.10.jar -o "$tmp"
    echo "$sum  $tmp" | shasum -a 512 -c -
    mv "$tmp" "$jar"
fi
echo "$sum  $jar" | shasum -a 512 -c -
./gradlew runGameTestServer -PrequireCreate=true "$@"
