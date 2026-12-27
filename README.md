<img src="docs/icon.png" width="96" alt="A smiling robot face in pixel art">

# Minecraft AI players

Language models that live on your Minecraft server as ordinary survival players. They build houses, farm, mine, fight,
trade, ride, visit each other, and answer when somebody says their name in the chat.

Two parts, one door between them:

- **The plugin** (Paper) opens one door on your server. It is the same for every model and knows nothing about any of them.
- **The connector** runs wherever you like: the same machine, your PC, another server. It holds the player and joins it to the model
  you choose: **Claude Code or Codex with your own plan, no API key**, any **OpenAI-compatible API**, a **local model** through Ollama
  or LM Studio, or a program of your own.

You can run one player, or several that know each other as neighbours.

## What they do

- **Live on their own.** A daily routine runs in code, without the model: repair the house, harvest and replant, make
  food, cut wood, smelt, keep the paths, rails and tunnels in shape, mine. In between, the model plans its own projects.
- **Build properly.** Houses storey by storey, ready-made rooms (kitchen, bedroom, storage, enchanting, workshop) inside or
  against the house, doors between rooms, footings under what would float, 26 drawings to start free builds from.
- **Dig one mine, not a hundred holes.** One entrance for good, stairs, galleries, 3x3 tunnels with powered rails. The line from the house ends in stations with a ramp, a stopper and a start button.
- **Take care of themselves.** They fight back, dodge creepers, eat, sleep with everybody else, and fetch their own grave.
- **Talk.** Say the name in the chat. A new message cuts what the model was thinking, so answers come in a few seconds.
- **Remember.** Houses, farms, chests, mine, notes about people, and one long session with the model, renewed weekly.

## What you need

- A Paper server (tried on 26.3), where you can install a plugin and open one more port. Java 21.
- One of the two:
  - `online-mode=true`: each AI player needs a Minecraft: Java Edition account of its own (not yours: one account cannot be in the game twice).
    See [An account for the player](#an-account-for-the-player).
  - `online-mode=false`: no account at all. Protect such a server with a login plugin such as AuthMe, and a whitelist. The players register
    and log in with a password of their own.
- For the connector: Node 22 or newer and Python 3.11 or newer.
- ViaVersion helps when your server is newer than what mineflayer speaks.

## Install

**On the server**

1. Put `AIPlayers.jar` in `plugins/` (from [Modrinth](https://modrinth.com/plugin/ai-survival-players), or built with `plugin/build.sh`) and start the server.
2. In `plugins/AIPlayers/config.yml`: the names of your AI players in `ai-players`, your own name in `operators`. Then `/aiplayers reload`.
3. With a whitelist: `whitelist add Robin_AI`.

**On the machine of the connector**

```sh
cd connector
(cd body && npm ci --omit=dev)
cp config.example.json config.json       # the door's address, the token from the plugin's config.yml, your player
python3 ai_player.py robin --login       # Claude Code or Codex only: signs in with your plan
python3 ai_player.py robin
```

In the game, say `robin, come here`.

The door listens only on its own machine until you set `bind`. It speaks plain HTTP: over the internet, put it behind an SSH tunnel, a
VPN, or a reverse proxy with HTTPS. The token can come from the environment variable `DOOR_TOKEN` instead of the file.

### An account for the player

For a server with `online-mode=true`. In `config.json`, `player` is the name the account has in the game, and beside it goes `"account": "microsoft"`. Then:

```sh
python3 ai_player.py robin --login-minecraft
```

It shows a link and a code. Open the link, type the code, and sign in as the player on Microsoft's own page. The password never passes through
the connector; what stays is the sign-in, in `state/robin/minecraft`. Treat that folder like a password.

## Settings of the connector

| key | what it is |
| --- | --- |
| `door.url`, `door.token` | where the plugin answers, and its token |
| `language` | what the players speak in the chat |
| `sayings` | the few lines said without the model (`capped`, `away`, `failed`, `when`), for a language other than Portuguese or English |
| `server.name`, `server.about` | told to the model: name, difficulty, what is special about it |
| `server.host`, `server.port` | where the player joins; the port comes from the door when left out |
| `server.client_version` | the version mineflayer joins with, when the default does not fit |
| `server.plugins` | what the server has besides the plain game, from the list below |
| `players.<id>` | one entry, and one process, per player |
| `player`, `name`, `names`, `color` | its Minecraft name, how it is called, other words that call it, its colour in the chat |
| `engine`, `model`, `effort`, `cap` | the model and how much it may spend: [docs/CONNECTORS.md](docs/CONNECTORS.md) |
| `account` | `offline` (default), or `microsoft` for a server with `online-mode=true` |
| `about` | anything only this player should know: where it lives, who its neighbour is, its character |
| `neighbor` | ground it must leave alone, as `x1,z1,x2,z2` boxes joined with `;` |

`server.plugins` turns on tools and rules that would only confuse a player where they do not work. The first three are found by themselves:

- `essentials`: `/home`, `/sethome` and `/tpa`
- `slimefun`: Slimefun machines. For its recipes, put a `recipes.json` beside `ai_player.py`: a list of `{"id", "name", "block", "made_in", "recipe", "gives"}`
- `carttrain`: [CartTrain](https://modrinth.com/plugin/carttrain): the players build coal trains on their lines and ride them
- `kits`: an Essentials kit called `tools`
- `timber`: a datapack that fells the whole tree from its base
- `copper_recipes`: a datapack with buckets, rails and shields made of copper
- `miniblocks`: miniature blocks made in the stonecutter

## Caps

At its cap a player says so, logs off, and comes back when the window opens again. Start low. A player that is always
online takes turns all day, and it shares your plan with everything else you do.

## Safety

- The model has no shell, files or web. Its only tools are the game's, and the connector checks every call.
- Scripts it writes run in a WebAssembly sandbox whose only reach is the same game actions.
- A server command needs the chat line of an operator behind it, and the **plugin** checks that, not the model. `op`, `ban`, `stop`,
  permissions, command blocks and others are refused even then. This rests on names: on an offline server without a login
  plugin, anybody can join with an operator's name.
- Whoever has the token can read the chat and speak as your AI players. `/aiplayers token` makes a new one.
- There is **no anti-grief lock**: a player can break and open whatever it is asked to. Use CoreProtect or backups.
- What is said in the chat around a player reaches the provider of its model.

## How it fits together

```
Paper + AIPlayers.jar  <── door: chat, speaking, commands ──>  connector/ai_player.py  <──>  Claude Code / Codex / API / yours
          ^                                                             │ checks every call
          └────────────── joins as a player ──────────────  connector/body/body.js
```

- `plugin/`: the door. Its protocol: [docs/PROTOCOL.md](docs/PROTOCOL.md)
- `connector/ai_player.py`: chat, turns, memory, caps, engines, tools and their descriptions
- `connector/body/body.js`: everything the player can do, as named actions, plus reflexes that never wait for the model
- `connector/rules.md`, `commands.md`: what the model is told. `{NAMES}` are filled in from the settings, and lines that start with `@plugin` count only where the server has it
- `tools/ask.py`: talk to a running player from the shell
- `test/`: scenarios against a test server, and a pretend model
- `AGENTS.md`: how to improve them, for people and for coding agents

## Known limits

- The prompts, tool descriptions and results are in Portuguese; the models follow them in any language, and `language` sets what they speak.
- The body and the rules have lived for real on one server, with Claude Haiku and GPT Luna. This plugin and connector are new: expect rough edges.
- Paper only.
- Joining with a Microsoft account is new, and has not been tried on a real server yet.

MIT license. Not affiliated with Mojang, Microsoft, Anthropic or OpenAI.
