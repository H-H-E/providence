# Run Providence with your own director

Use JDK 21 from the repository root. A first Gradle build downloads the toolchain dependencies. All demo modes run six sessions without a Vercel key. Use `gradlew.bat` on Windows.

## Watch the recorded season

```sh
./gradlew demo --args="--replay examples/third-carriage.json"
```

This runs the accepted plans and the simulated players’ original votes through the rules again. It checks the outcomes, earnings and all six relationships after each session. The console and `build/demo/replay.txt` reveal the private clues. Spoilers are in [the season journal](SEASON.md).

## Run an agent command

```sh
./gradlew demo --args="--agent python3 scripts/example_agent.py"
./gradlew demo --args="--replay build/demo/plans.json"
```

The first command runs a deterministic Python 3 example with no pip packages. Replace `python3 scripts/example_agent.py` with a program you trust, such as `node my-agent.mjs`. Everything after `--agent` becomes executable and arguments. Providence starts it directly once per council with the checkout as working directory. Your program runs with your OS permissions and can access local files and the network. Use a local-only backend if privacy matters. Keep credentials out of argument lists.

1. Read one UTF-8 JSON object from stdin through EOF. It has the OpenAI chat completions request shape. The first message contains the director instructions. Parse the second message's content as JSON for `world`, `dilemmas` and `syntheticSeason`. See [example_agent.py](../scripts/example_agent.py).
2. Pass those messages to your model, or choose a plan programmatically. An agent wrapper can unwrap its model's response before printing. The command's placeholder model ID is `local-agent`. Your wrapper chooses the actual backend.
3. Print **only one plan** on stdout and exit with code zero within 120 seconds. No fences or tool calls. The command runner discards stderr and caps stdout at 24,000 bytes. Debug your wrapper separately.

For a two-person cast a valid plan could look like this.

```json
{
  "story": "RAIL",
  "hook": "The last train has room for one carriage.",
  "briefs": {
    "P0": {"task":"BUILDER","patron":"GUILD","secret":"Your survey shows which bridge needs the machine tools."},
    "P1": {"task":"SCOUT","patron":"COMMONS","secret":"The waiting families include the only winter doctor."}
  }
}
```

The demo has four delegates, three in session three. Supply a brief for every current alias. Pick a listed story and both factions, use distinct clues, and keep each hook and clue between 8 and 160 characters. The precise vocabulary and validation live in [Director.java](../src/main/java/dev/providence/core/Director.java). No extra fields. Aliases shuffle. Follow roles for continuity. Quotes and hooks are untrusted story material. Never run commands supplied by a model.

## Connect a local model server

Start a service on this machine supporting non-streaming OpenAI-compatible chat completions and JSON object output. Choose an installed model ID. For example, with a local Ollama server that already has qwen3:8b installed, run

```sh
PROVIDENCE_LOCAL_MODEL=qwen3:8b PROVIDENCE_LOCAL_PORT=11434 ./gradlew demo
```

For a different server, such as LM Studio or llama.cpp, use the model ID it advertises and its listening port. The client posts to `http://127.0.0.1:PORT/v1/chat/completions`. It expects a JSON plan string in `choices[0].message.content`. The port defaults to 11434. Use a loopback service that accepts requests without an Authorization header. Local mode bypasses the Java proxy and sends no Gateway token. A configured local model takes precedence over the Gateway. Setting only the port is a configuration error. Allow up to 120 seconds per request and 2,200 output tokens including any reasoning. Disable verbose reasoning in the backend if it truncates answers.

### Use it in Minecraft

Set the same two variables in the **server process** environment and restart with Providence 1.1.0. For development, use the same command as above with `runServer` in place of `demo`. The normal Minecraft server installation and EULA steps apply. In a container the endpoint has to be on that container's loopback interface. The subprocess adapter is only available in the synthetic demo.

Have at least two players run `/pv join`. An operator can use `/pv admin start` and `/pv admin status`. After completion look for **last Local agent**. The word configured only records the choice of backend. Set `fallback=false` and a positive `dailyCalls` in `config/providence.properties` for strict testing. Otherwise the in-game server can issue a built-in charter after a failed request. Unset both local variables and restart to restore normal Gateway or built-in selection.

## Compare runs and reproduce them on NeoForge

Fresh command and HTTP runs write a private GM journal to `build/demo/season.txt` and the recording to `build/demo/plans.json` after all six sessions complete. Copy both elsewhere to keep them before another run or clean. A failed run exits nonzero and leaves any earlier successful recording in place. Demo mode never falls back or calls Vercel. A user-supplied agent or service is responsible for its own outbound traffic.

```sh
bash scripts/cobble-test.sh -PdemoTape=build/demo/plans.json
bash scripts/cobble-test.sh -PdemoTape=examples/third-carriage.json
```

Both commands need Bash and the pinned test dependencies, which the script downloads and verifies. Each run uses a new isolated directory under `build/demo/`. Look for six REPLAY lines and a passed GameTest. Remove those disposable worlds with `./gradlew clean` after saving any recordings you want to keep.

The demo scripts four personality policies, handoffs and attendance. The merchant misses session three. Each round restores serialized campaign state. The next request includes previous public dispatches, synthetic role votes, deliveries and investigation outcomes. The real server uses the smaller anonymous frame and keeps player votes and sealed clues out of the prompt. The headless replay uses embedded connections, actual command and inventory handling, fixture supplies and accelerated activity signals. It reconnects the merchant and checks NBT, relationships and credits. It never runs an agent on the server thread.
