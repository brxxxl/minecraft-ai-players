# The door

The AIPlayers plugin opens one HTTP port. It is the same for every model: nothing in it knows what is on the other side.
Anything that speaks this protocol is a connector.

Every request carries `Authorization: Bearer <token>`, the token of `plugins/AIPlayers/config.yml`. Bodies and answers are JSON.
Status 200 means the answer stands; otherwise `{"ok": false, "error": "..."}` (400 bad request, 401 token, 404 no such thing, 500).

| request | what it does |
| --- | --- |
| `GET /v1/info` | `protocol`, `minecraft`, `online_mode`, `port`, `operators`, `ai_players`, `players` online, `plugins` |
| `GET /v1/events` | `{"last": id}`: where to start listening from |
| `GET /v1/events?after=ID&wait=25` | Waits up to `wait` seconds (30 at most) for something newer. `{"last": id, "events": [...]}` |
| `POST /v1/say` | `{"player", "lines": [...], "color": "#RRGGBB"}`: speaks in the chat as an AI player |
| `POST /v1/command` | `{"player", "command", "as": "console" or "operator", "event": ID}` gives `{"ok", "output"}` |
| `POST /v1/areas` | `{"player", "boxes": [...]}`: tells where this player's houses and farms are, and gets those of the others |

An event is `{"id", "time", "type", "player", "message", "operator", "ai"}`. `type` is `chat`, `join` or `quit`. `operator` is true
when an operator wrote it, `ai` when an AI player did. The last 500 are kept.

**Commands.** The door runs one only with the `event` of a chat line that an operator wrote in the last ten minutes, and never one of
`blocked-commands`, not even inside `/execute`. Each is written to the server's log and shown to the operator. A model that
was talked into something by another player has no such line to show.

**Joining.** The door does not put anybody in the world. The connector's player joins like any Minecraft client.
