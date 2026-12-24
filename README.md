# Minecraft AI players

Language models that live on your Minecraft server as ordinary survival players. They build houses, farm, mine, fight,
trade, ride, visit each other, and answer when somebody says their name in the chat.

Each one is a real player in the world (through [mineflayer](https://github.com/PrismarineJS/mineflayer)), driven by
either **Claude Code** or **Codex**, signed in with your own plan. You can run one, or several that know each other as neighbours.

## What they do

- **Live on their own.** A daily routine runs in code, without the model: repair the house, harvest and replant, make
  food, cut wood, smelt, keep the paths, rails and tunnels in shape, mine. In between, the model plans its own projects.
- **Build properly.** Houses storey by storey, ready-made rooms (kitchen, bedroom, storage, enchanting, workshop) inside or
  against the house, doors between rooms, footings under what would float, 26 drawings to start free builds from.
- **Dig one mine, not a hundred holes.** One entrance for good, stairs, galleries, 3x3 tunnels with powered rails.
- **Take care of themselves.** They fight back, dodge creepers, eat, sleep with everybody else, and fetch their own grave.
- **Talk.** Say the name in the chat. A new message cuts what the model was thinking, so answers come in a few seconds.
- **Remember.** Houses, farms, chests, mine, notes about people, and one long session with the model, renewed weekly.

## What you need

- A Linux machine with systemd that runs the Minecraft server. The players run next to it: they read its log and use RCON on localhost.
- A server in **offline mode** (`online-mode=false`), or a proxy that lets these names in: the players have no Microsoft account.
  Protect an offline server with a login plugin such as AuthMe, and a whitelist. The players register and log in with a password of their own.
- Paper is what this was built on. Any server the client version can join should do; ViaVersion helps when yours is newer than mineflayer.
- Node 22 or newer, Python 3.11 or newer.
- [Claude Code](https://claude.com/claude-code) or the Codex CLI, with a plan. **Every turn spends from that plan**: see the caps below.

## Install

1. In `server.properties`: `enable-rcon=true` and a long random `rcon.password`. Keep the RCON port closed to the internet. Restart the server.
2. Get the code and write your settings:
   ```sh
   cp config.example.json config.json
   $EDITOR config.json
   ```
3. Put the command of the engine you chose where every user can run it: `/usr/local/bin/claude` or `/usr/local/bin/codex`.
4. Create the users and files, then sign the player in with your own account (once per player):
   ```sh
   sudo ./install.sh
   sudo -u ai-robin env HOME=/var/lib/ai-robin claude     # then /login
   sudo -u ai-robin env HOME=/var/lib/ai-robin codex login --device-auth     # or this, for Codex
   sudo systemctl restart ai-player-robin
   ```
5. With a whitelist: `whitelist add Robin_AI`.
6. Watch: `journalctl -fu ai-player-robin`. In the game, say `robin, come here`.

Run `sudo ./install.sh` again after every change to the code or to `config.json`. `sudo ./install.sh --remove` takes the services away.

## Settings

| key | what it is |
| --- | --- |
| `operator` | your Minecraft name: the only one who may ask for server commands or creative mode |
| `language` | what the players speak in the chat |
| `sayings` | the four lines said without the model (`capped`, `away`, `failed`, `when`), for a language other than Portuguese or English |
| `server.name`, `server.about` | told to the model: name, difficulty, what is special about it |
| `server.dir` | the server's folder, with `server.properties` and `logs/` |
| `server.service` | the server's systemd unit, if it has one: the players start and stop with it |
| `server.host`, `server.port`, `server.rcon_port` | where the game and RCON answer; an IP other than localhost only for a container on the same machine |
| `server.client_version` | the version mineflayer joins with; empty for the default |
| `server.plugins` | what the server has besides the plain game, from the list below |
| `players.<id>` | one entry per player. The id (lowercase) names its service and users |
| `player`, `name`, `names`, `color` | its Minecraft name, how it is called, other words that call it, its colour in the chat |
| `engine`, `model`, `effort` | `claude` or `codex`; the model, and how hard it thinks (empty model: the CLI's default for Codex) |
| `cap` | Claude: `five_hour_usd` and `week_usd`, at API prices. Codex: `five_hour_percent` and `week_percent` of the plan |
| `about` | anything only this player should know: where it lives, who its neighbour is, its character |
| `neighbor` | ground it must leave alone, as `x1,z1,x2,z2` boxes joined with `;` |

`server.plugins` turns on tools and rules that would only confuse a player where they do not work:

- `essentials`: `/home`, `/sethome` and `/tpa`
- `kits`: an Essentials kit called `tools`
- `slimefun`: Slimefun machines. For its recipes, put a `recipes.json` beside `bridge.py`: a list of `{"id", "name", "block", "made_in", "recipe", "gives"}`
- `timber`: a datapack that fells the whole tree from its base
- `copper_recipes`: a datapack with buckets, rails and shields made of copper
- `miniblocks`: miniature blocks made in the stonecutter

## Caps

At its cap a player says so, logs off, and comes back when the window opens again. Start low. A player that is always
online takes turns all day, and it shares your plan with everything else you do.

## Safety

- The model has no shell, files or web. Its only tools are the game's, served by `bridge.py`, which checks every call.
- It runs as a system user of its own, in a systemd unit that sees neither your home nor the rest of your network.
- Scripts it writes run in a WebAssembly sandbox whose only reach is the same game actions.
- Server commands exist only in a separate turn that reads the operator's messages and nobody else's. `op`, `ban`, `stop`,
  permissions, command blocks and others are refused there too. This rests on names: on an offline server without a login
  plugin, anybody can join with the operator's name.
- There is **no anti-grief lock**: a player can break and open whatever it is asked to. Use CoreProtect or backups.
- Everything a player says in the chat to it reaches the model's provider.

## How it fits together

```
Minecraft log ──> bridge.py ──> claude -p / codex exec ──> mcp_game.py ──> bridge.py ──> body/body.js ──> Minecraft
                  chat, memory,   one turn                  the game's       checks         the player:
                  caps, turns                               tools (MCP)      each call      paths, building, fights
```

- `body/body.js`: everything the player can do, as named actions, plus reflexes that never wait for the model
- `bridge.py`: chat, turns, memory, caps, tools and their descriptions
- `rules.md`, `commands.md`: what the model is told. `{NAMES}` are filled in from the settings, and lines that start with `@plugin` count only where the server has it
- `tools/ask.py`: talk to a running player from the shell
- `test/`: scenarios against a test server
- `AGENTS.md`: how to improve them, for people and for coding agents

## Known limits

- The prompts, tool descriptions and results are in Portuguese; the models follow them in any language, and `language` sets what they speak.
- It has run for real on one server: Paper with AuthMe, EssentialsX and Slimefun. Other setups will find rough edges.
- Joining is offline only: there is no Microsoft login.
- Bedrock players see them, but the players themselves are Java.

MIT license. Not affiliated with Mojang, Microsoft, Anthropic or OpenAI.
