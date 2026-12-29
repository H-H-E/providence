#!/usr/bin/env bash
# Build and exercise all three isolated stacks. Fail if a test silently goes missing.
set -euo pipefail
cd "$(dirname "$0")/.."
unset AI_GATEWAY_API_KEY PROVIDENCE_LOCAL_PORT PROVIDENCE_LOCAL_MODEL
mkdir -p build/verification
verify_stack() {
    local profile=$1 log=build/verification/$1.log
    shift
    "$@" 2>&1 | tee "$log"
    for marker in 'Trails passed' 'Council passed' 'Reconnect passed' 'required tests passed' 'BUILD SUCCESSFUL'; do
        grep -Fq "$marker" "$log" || { echo "Missing $marker in $profile"; exit 1; }
    done
}
verify_stack base ./gradlew build runGameTestServer
verify_stack create bash scripts/create-test.sh
verify_stack combined bash scripts/cobble-test.sh
grep -Fq 'PASS •' build/verification/base.log
grep -Fq 'Create=false' build/verification/base.log
grep -Fq 'Create=true' build/verification/create.log
grep -Fq 'Cobblemon=true' build/verification/combined.log
jar tf build/libs/providence-1.1.0.jar >build/verification/contents.txt
grep -Fxq 'META-INF/neoforge.mods.toml' build/verification/contents.txt
if grep -E 'CouncilGameTest|Simulation|council.nbt|\.jar$' build/verification/contents.txt; then
    echo "Unexpected content in the runtime jar"
    exit 1
fi
