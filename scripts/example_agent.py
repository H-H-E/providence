"""Offline protocol example. Replace choose() with your own agent or local inference."""
import json
import sys


def choose(request):
    turn = json.loads(request["messages"][-1]["content"])
    world = turn["world"]
    session = len(turn["syntheticSeason"])
    assert len(world["cast"]) == (3 if session == 3 else 4)
    if session > 1:
        assert "gave" in turn["syntheticSeason"][-1]
    # A deterministic example so contributors can exercise both sides of the protocol.
    story, hook = [
        ("RAIL", "A railway porter found a ledger stitched into an empty seat."),
        ("COPPER", "The book lists a copper bell that never reached the station."),
        ("KINETIC", "The missing bell is turning up in pieces inside the pump."),
        ("HARVEST", "Someone paid for the last casting with the village seed grain."),
        ("ARCHIVE", "The water has lifted a false page from the ledger."),
        ("LIGHT", "A lamp beneath the railway casts the bell maker's seal on the wall."),
    ][session - 1]
    assert story in world["eligible"]
    clues = {
        "ENGINEER": "Your pattern book shows the original casting.",
        "MERCHANT": "Only your receipt carries both signatures.",
        "BUILDER": "You know which wall has a hollow course of bricks.",
        "SCOUT": "You saw the night porter carry a grain sack into the shaft.",
    }
    return {
        "story": story,
        "hook": hook,
        "briefs": {
            actor["alias"]: {
                "task": actor["specialty"],
                "patron": "GUILD" if (i + session) % 2 else "COMMONS",
                "secret": clues[actor["specialty"]],
            }
            for i, actor in enumerate(world["cast"])
        },
    }


if __name__ == "__main__":
    json.dump(choose(json.load(sys.stdin)), sys.stdout)
