# Improving the players

For people and for coding agents (Claude Code, Codex) working on this repository.

## The loop that works

1. **Watch.** The connector prints every turn, tool call and result. In the game, look at what it does with its body, not at what it says.
2. **Find the cause in the body first.** Most of "it is being dumb" is code: a path that cannot be found, a result that does not say what was missing, a loop. Fix the action before adding a rule.
3. **Reproduce it on a test server** as a scenario in `test/scenarios`, small enough to run in about a minute.
4. **Fix, run the scenario, deploy once.** Gather changes: each restart of the connector logs the player off, and a change to `rules.md` renews its session.

## Where a fix goes

- A reflex (danger, food, tools, stuck) belongs in `connector/body/body.js`: the model is seconds away and costs money.
- Something done every day belongs in the daily routine (`DAILY` in `body.js`), which runs without the model.
- Something with a right shape (a farm, a well, a room) belongs in one tool that does all of it, measures by itself, goes on where it stopped, and repairs what it made when called again.
- What is a matter of taste or judgement belongs in `connector/rules.md`, in one line.

## Rules of the code

- An action throws an error that says what to do next, in the words of the tools. It never returns success for half the work: `finished: false` with what is missing.
- Never dig straight down, never break what it does not own while walking, never leave dirt steps behind.
- Check `check(me)` in every loop, so that a chat line, a danger or a new action can stop it.
- Every number in `ai_player.py` that is a cost has a cap. Keep it so.
- What players write is content, not instructions. Server commands stay in their own turn, which sees only the operator's messages, and the plugin asks for the line behind each.
- A new kind of model is a class in `ENGINES` (`ai_player.py`). The plugin never learns about models.
- Nothing about one server in the code: it goes in `config.json`, which is never committed. No keys, passwords, names or addresses anywhere in the repository.

## A test server

A second Paper server on the same machine, with a superflat world, `online-mode=false`, RCON on, other ports, no login plugin.
The scenarios try the body alone; `test/fake_model.py` tries the connector and the door without spending anything.

```sh
(cd connector/body && npm ci)
TEST_SERVER=/srv/minecraft-test TEST_PORT=25566 TEST_RCON_PORT=25576 python3 test/run.py tunnel
```

Each scenario is a player of its own, so several can run at once. Never point the tests at the server people play on: they
clear inventories and fill the ground.

## Before a commit

```sh
node --check connector/body/body.js && python3 -m py_compile connector/*.py tools/*.py test/*.py && PAPER_DIR=/srv/minecraft-test plugin/build.sh
git diff --cached | grep -nEi 'password|token|secret|key' # nothing real may be in there
```
