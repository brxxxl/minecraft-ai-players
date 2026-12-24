# Connecting a model

The connector (`connector/ai_player.py`) joins the door, the player's body and one model. Which model is `engine` in `config.json`.

## Claude Code or Codex, with a plan and no API key

```json
"engine": "claude", "model": "claude-haiku-5-5", "effort": "medium", "cap": {"five_hour_usd": 5, "week_usd": 25}
"engine": "codex", "model": "", "effort": "medium", "cap": {"five_hour_percent": 20, "week_percent": 20}
```

Sign in once: `python3 ai_player.py robin --login`. The sign-in lives in `state/robin`, apart from the one you use for work, and
the player sees none of your settings, sessions or files. `claude` caps count what the turns would cost at API prices;
`codex` caps are points of your plan's windows. Check that your plan's terms allow this use.

## Any OpenAI-compatible API, local or not

```json
"engine": "openai", "base_url": "http://127.0.0.1:11434/v1", "model": "qwen3:14b"
"engine": "openai", "base_url": "https://openrouter.ai/api/v1", "model": "vendor/model", "api_key_env": "OPENROUTER_API_KEY"
```

`api_key_env` is the *name* of an environment variable. The key itself never goes in a file here. `options` is added to every
request (`{"temperature": 0.7}`). Caps: `five_hour_tokens` and `week_tokens`. The model must be able to call tools and have room for
about 30,000 tokens; small local models get lost with this many tools.

## A program of your own

```json
"engine": "command", "command": ["python3", "/path/to/my_engine.py"]
```

It runs once per turn. On stdin: `{"rules", "prompt", "schema", "tools"}`. The last line it prints is the answer:
`{"messages": ["said in the chat"], "remember": [], "plan": "what it is up to", "tokens": 1234}`.
To play, it starts the MCP server named in `GAME_MCP` over stdio with the environment it was given (`GAME_TURN`, `GAME_ADDRESS`), or
hands it to an agent that knows MCP. It is ended when somebody speaks in the chat.

## Another connector altogether

Nothing here is needed: [PROTOCOL.md](PROTOCOL.md) is all the door asks for.
