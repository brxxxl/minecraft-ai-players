#!/usr/bin/env python3
"""An AI player in Minecraft: a language model (Codex or Claude Code) in the chat and in the world, as one player.

One process per player; WHO picks the player in config.json. Saying one of its names in the chat opens a few minutes in
which the chat goes to the model, which answers and plays through a mineflayer player (body/body.js). The model runs as
a system user of its own with every built-in tool off: its only tools are the ones this file serves (through
mcp_game.py), and this file decides what each turn may use:
  - any player's messages, and its own free time: chat and what a survival player does, within body.js's rules;
  - scripts it writes run inside body.js in a WebAssembly sandbox whose only reach is those same actions;
  - server commands: only when the operator wrote, and then in a separate turn that sees nothing but the operator's messages.
It plays in survival; only the operator can order it into creative.
The turns share one session, renewed every week or when rules.md changes; the new one starts with the old one's summary.
Command turns stay fresh and ephemeral. The bridge's own small memory (3 days, STATE_DIR) starts a session that could not be resumed.
With nobody talking it lives its own survival life, one "solo" turn after another; a chat line interrupts it.
Its use of the plan stops at the caps of config.json: then it logs off until the window resets.
"""

import hashlib
import json
import os
import pwd
import queue
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.environ.get("CONFIG", f"{HERE}/config.json"), encoding="utf-8") as f_:
    CONFIG = json.load(f_)
OPERATOR = CONFIG["operator"]
SERVER = {"name": "Minecraft", "about": "survival", "host": "127.0.0.1", "port": 25565, "rcon_port": 25575, "client_version": "", "plugins": [], **CONFIG.get("server", {})}
LANGUAGE = CONFIG.get("language", "português do Brasil")
# The few lines said without the model; "sayings" in config.json puts them in any other language.
SAYINGS = {**({"capped": "Bati meu limite de uso por agora, vou deslogar. Volto {when}.", "away": "Bati meu limite de uso, volto {when}.", "failed": "Buguei aqui, tenta de novo daqui a pouco.", "when": "%d/%m às %H:%M"}
              if LANGUAGE.lower().startswith("port") else
              {"capped": "I hit my usage limit for now, logging off. Back {when}.", "away": "I hit my usage limit, back {when}.", "failed": "I glitched, try again in a bit.", "when": "%b %d at %H:%M"}), **CONFIG.get("sayings", {})}
# Each player is its own service, users and state. The names are what people call it in the chat.
PLAYERS = {k: {"names": [k], "color": "#B266FF", "engine": "claude", "user": f"ai-{k}", "body": f"aibody-{k}", "dir": f"ai-player-{k}", "name": k.capitalize(), "about": "", "neighbor": "", **p}
           for k, p in CONFIG["players"].items()}
for p_ in PLAYERS.values():
    p_["names"] = "|".join(re.escape(n) for n in sorted({p_["player"], *p_["names"]}, key=len, reverse=True))
ME = PLAYERS[os.environ.get("WHO") or next(iter(PLAYERS))]
PLAYER, NAMES, NAME = ME["player"], ME["names"], ME["name"]
PEERS = {p["player"]: p for p in PLAYERS.values() if p is not ME}  # what they say goes out through tellraw, so each hands it to the other
MENTION = re.compile(rf"\b({NAMES})\b", re.I)
TO_PEER = re.compile(rf"\b({'|'.join(p['names'] for p in PEERS.values()) or '(?!)'})\b", re.I)
HALT = re.compile(r"\W*(?:(?:NAMES)\W+(?:para|pare|parar|stop)|(?:para|pare|parar|stop)\W+(?:NAMES))\W*".replace("NAMES", NAMES), re.I)
# Only player chat comes from the async chat thread; /say, tellraw, the console and Dynmap's web chat do not.
CHAT = re.compile(r"^\[\d\d:\d\d:\d\d\] \[Async Chat Thread - #\d+/INFO\]: (?:\[Not Secure\] )?<([A-Za-z0-9_.]{1,17})> (.+)$")
CREATIVE = re.compile(r"criativo|creative|\bgmc\b|gamemode|\bgm\b", re.I)
LOG = "/run/mclogs/latest.log"
STATE_DIR = f"/var/lib/{ME['dir']}"
SOCK = f"/run/{ME['dir']}/tools.sock"
CODEX = "/usr/local/bin/codex"
CLAUDE = "/usr/local/bin/claude"
# Claude's plan cannot be read without a terminal, so this counts what the player's turns cost at API prices, in dollars per window.
CAPS = ME.get("cap", {})
CLAUDE_CAP = {"five_hour": (5 * 3600, CAPS.get("five_hour_usd", 5)), "seven_day": (7 * 86400, CAPS.get("week_usd", 25))}
CLAUDE_ROOM = 0.9     # and it stops while the account itself is this far into a window: the rest is for its owner
WORK = f"/var/lib/{ME['user']}/work"
WINDOW = 180          # seconds the chat stays with it after a mention or her last answer
DEBOUNCE = 1.5        # wait for a burst of messages to end before a turn
CAP = {"primary": CAPS.get("five_hour_percent", 20), "secondary": CAPS.get("week_percent", 20)}  # Codex: percentage points of the 5-hour and the weekly window it may use
CAP_FILE = f"{STATE_DIR}/cap.json"      # a temporary change: {"primary": 40, "until": epoch}
SOLO_PER_HOUR = 200   # turns of her own; a stop for a loop gone wrong, not the usage cap
SOLO_PAUSE = 3        # seconds before her next own turn, after one that did something
IDLE_PAUSES = (10, 20, 40)  # and after one, two, three or more in a row that did not
ROUTINE_AFTER_CHAT = 45  # seconds without chat before her daily routine starts or goes on
SOLO_AFTER_CHAT = 10  # and after someone talked to her
SOLO_TALK = 600       # she speaks unasked at most once in this many seconds
PEER_TALK = (4, 600)  # at most 4 lines from the other one in 10 min: enough to answer, not to chat all day
PER_PLAYER = (5, 30)  # at most 5 messages from one player in 30 s reach it
TURN_TIMEOUT = 600
COMMAND_TIMEOUT = 100  # under the MCP tool timeout (120 s): the command turn runs inside a tool call
MEMORY_AGE = 3 * 86400
SESSION_AGE = 7 * 86400
COMPACT_AT = 60000    # tokens of conversation after which Codex summarizes the session by itself: what a turn costs grows with it
TRANSCRIPT = 40       # chat lines a turn sees
ACTIONS = 12          # her last actions a turn sees
NOTES = (60, 6000)    # at most 60 notes and 6000 characters of them
SAY = (5, 250)        # messages per answer, characters per message (the chat's own limit is 256)

BRAIN = pwd.getpwnam(ME["user"])
BODY_USER = pwd.getpwnam(ME["body"])
CREDS = os.environ.get("CREDENTIALS_DIRECTORY", f"/run/credentials/{ME['dir']}.service")

DENIED = {
    "stop", "restart", "reload", "rl", "op", "deop", "ban", "ban-ip", "banip", "banlist", "tempban", "tempbanip",
    "pardon", "pardon-ip", "pardonip", "unban", "unbanip", "whitelist", "kickall", "lp", "luckperms", "perm", "perms",
    "permission", "permissions", "authme", "login", "l", "register", "reg", "changepassword", "unregister", "premium",
    "freemium", "logout", "email", "captcha", "totp", "2fa", "sudo", "plugins", "pl", "plugman", "save-off", "save-on",
    "save-all", "debug", "debugpaste", "jfr", "perf", "spark", "timings", "transfer", "datapack", "function",
    "schedule", "return", "forceload", "tick", "setidletimeout", "co", "coreprotect", "core", "chunky", "dynmap",
    "dmap", "dmarker", "geyser", "floodgate", "floodpass", "mcxboxbroadcast", "viaversion", "viabackwards", "tab",
    "btab", "worldborder", "wb", "publish", "essentials", "ess", "paper", "spigot", "bukkit", "version", "ver",
    "about", "icanhasbukkit", "minecraft", "sfblocks", "cs", "worldedit", "we",
}
# Text that would hand a command to something else that runs it later: a command block, a sign, a clickable message.
FORBIDDEN = re.compile(r"command_block|click_?event|run_command|suggest_command", re.I)
DENIED_DATA = re.compile(r"\bdata\s+(modify|remove|merge)\b", re.I)

NUM, STR = {"type": "number"}, {"type": "string"}
BOXES = {"type": "array", "description": "caixas de blocos, cada uma com os dois cantos incluídos; um bloco só = cantos iguais",
         "items": {"type": "object", "properties": {k: {"type": "integer"} for k in ("x1", "y1", "z1", "x2", "y2", "z2")},
                   "required": ["x1", "y1", "z1", "x2", "y2", "z2"]}}
ITEMS = {"type": "array", "items": {"type": "object", "properties": {"item": STR, "count": {"type": "integer"}}, "required": ["item"]}}
LOOK_TOOLS = [
    ("status", "Onde você está e como está: posição, vida, fome, hora, o bloco embaixo, o que está fazendo, quem está online.", {}, []),
    ("nearby", "Jogadores, mobs e itens no chão perto de você, com distância, direção e posição. looking_at é o bloco "
     "para onde o jogador está olhando: é o 'ali' ou 'aqui' de quem fala.",
     {"radius": {"type": "integer", "description": "1 a 64, padrão 24"}}, []),
    ("inventory", "O seu inventário, o item na mão e a armadura.", {}, []),
    ("find_block", "Os blocos mais próximos de um tipo.",
     {"name": {"type": "string", "description": "id sem minecraft:, ex. oak_log"}, "radius": {"type": "integer", "description": "1 a 64, padrão 32"}}, ["name"]),
    ("look_around", "O mapa do lugar visto de cima, em letras, com a altura de cada coluna. O de raio 8 já vem em cada turno (mapa); use depois de andar.",
     {"radius": {"type": "integer", "description": "2 a 16, padrão 8"}}, []),
    ("view", "Vê uma obra ou um pedaço do mundo por dentro, andar por andar, em letras, no mesmo formato da planta do build_plan. Use para conferir "
     "o que construiu, achar buraco ou bloco errado e planejar reforma.", {k: {"type": "integer"} for k in ("x1", "y1", "z1", "x2", "y2", "z2")},
     ["x1", "y1", "z1", "x2", "y2", "z2"]),
    ("house", "A sua casa mais perto, medida bloco a bloco: porta e lado da entrada, paredes, o lado de dentro, teto, o que falta (piso, parede, teto) e de que "
     "bloco, o que está dentro e fora, e o que fazer.", {}, []),
    ("chests", "O que você lembra dos seus baús, sem ir até lá: onde estão e o que tinha dentro na última vez que abriu. item filtra por parte do nome.", {"item": STR}, []),
    ("find_flat", "Procura terreno plano por perto para construir ou plantar. Devolve o canto noroeste e a altura do chão.",
     {"size": {"type": "integer", "description": "lado do quadrado, 3 a 20; conte a sobra do telhado"}, "radius": {"type": "integer", "description": "até 48"}}, ["size"]),
]
ACT_TOOLS = [
    ("go_to", "Anda até uma posição, mesmo longe. Sem y, para na altura que der.", {"x": NUM, "y": NUM, "z": NUM}, ["x", "z"]),
    ("come_to", "Anda até um jogador à vista.", {"name": STR}, ["name"]),
    ("follow", "Segue um jogador à vista até você usar outra ação ou stop.", {"name": STR}, ["name"]),
    ("wait", "Espera a ação em andamento acabar (até 80 s) e devolve o resultado, sem interromper.", {}, []),
    ("stop", "Para tudo o que você está fazendo.", {}, []),
    ("say", "Fala uma frase no chat na hora, sem esperar o fim da resposta. Use logo que pedirem algo demorado, antes de começar. Uma vez por pedido; não repita em messages o que já disse aqui.", {"text": STR}, ["text"]),
    ("climb_out", "Sai de um buraco cavando degraus na parede.", {}, []),
    ("stairs_down", "Cava uma escada para baixo até a altura to_y, para chegar em pedra e minério e poder voltar andando. Para sozinha antes de água, "
     "lava ou caverna, e tira os minérios das paredes.", {"to_y": {"type": "integer"}}, ["to_y"]),
    ("home", "O /home do servidor: set marca uma home onde você está, go teleporta para ela, delete apaga. Até 3; sem nome é a 'casa'.",
     {"action": {"type": "string", "enum": ["go", "set", "delete"]}, "name": {"type": "string", "description": "letras sem acento, números e _"}}, ["action"]),
    ("mark_place", "Guarda para sempre um lugar no seu mapa (casa, baú, mina, horta, base de alguém), que aparece no status com distância e direção. "
     "Sem posição, é onde você está. forget apaga.", {"name": STR, "x": NUM, "y": NUM, "z": NUM, "forget": {"type": "boolean"}}, ["name"]),
    ("gear", "Fabrica e veste o equipamento que falta, está no fim ou pode ser de material melhor, com o melhor que você carrega ou tem nos seus baús por perto, que olha primeiro (diamante, ferro, cobre, pedra, "
     "madeira, couro). Faz sozinha tábua, graveto e crafting table. Sem tools faz, nesta ordem: picareta, escudo, espada, peitoral, calça, capacete, "
     "bota, machado e pá.",
     {"tools": {"type": "array", "items": {"type": "string", "enum": ["pickaxe", "axe", "shovel", "sword", "hoe", "helmet", "chestplate", "leggings", "boots", "shield"]}}}, []),
    ("tunnel", "Minera um túnel de 1 de largura por 3 de altura em linha reta na altura em que você está, tirando todo minério que aparece nas paredes e pondo tochas. Para antes de "
     "água, lava e caverna, e quando a picareta, a vida, a fome ou o espaço acabam.",
     {"length": {"type": "integer", "description": "4 a 100"}, "direction": {"type": "string", "enum": ["north", "south", "east", "west"]}}, ["length", "direction"]),
    ("look_at", "Olha para um jogador (name) ou para uma posição (x, y, z).", {"name": STR, "x": NUM, "y": NUM, "z": NUM}, []),
    ("ask_tpa", "Pede teleporte até um jogador que está longe; ele precisa aceitar.", {"name": STR}, ["name"]),
    ("kit", "Pega um kit do servidor, de graça: tools (espada, pá, picareta e machado de pedra; de 10 em 10 s) ou guia (livro do "
     "Slimefun; de minuto em minuto). O tools só se faltar ferramenta: se tiver nos seus baús por perto, pega de lá. Pede 4 espaços livres no inventário.",
     {"name": {"type": "string", "enum": ["tools", "guia"]}}, ["name"]),
    ("build", "Coloca um tipo de bloco do seu inventário nas caixas dadas (até 128 blocos), só onde está vazio. "
     "Vale para bloco vanilla e máquina do Slimefun. against escolhe em que vizinho apoiar (hopper aponta para ele; tocha de parede).",
     {"item": {"type": "string", "description": "id do bloco, ex. cobblestone ou COMPACT_SMELTERY"}, "boxes": BOXES,
      "against": {"type": "string", "enum": ["down", "up", "north", "south", "east", "west"]}}, ["item", "boxes"]),
    ("models", "Modelos prontos de construção (obras: ponte, torre, farol, poço, fonte, coreto, estábulo, chalé, estufa, píer, pórtico, muro, estátua, armazém, estação de trilho, feira, moldura de portal; cômodos 7x7 que se encaixam: quarto, cozinha, sala, encantamento, oficina, depósito, poções, corredor, varanda), já na planta do build_plan. "
     "Sem kind, a lista; com kind, layers, legend e materiais. Quando um jogador pedir uma obra, olhe aqui antes de desenhar.", {"kind": STR}, []),
    ("remodel", "Remodela a sua casa com os cômodos prontos: quarto, cozinha, sala, encantamento, oficina, deposito, pocoes. Com floor (1 é o térreo) monta o cômodo num andar que já existe, "
     "tirando o que era do cômodo anterior; com side (norte, sul, leste, oeste) constrói um cômodo novo de 7x7 encostado nessa parede, com passagem e porta por dentro da casa; de novo no mesmo lado, emenda outro, "
     "até 3. Usa a madeira da casa, pega nos baús e fabrica o que dá. Baú com coisa dentro não sai do lugar. Sem nada, continua o que faltou ou mostra os cômodos que a casa tem.",
     {"room": STR, "floor": {"type": "integer"}, "side": STR}, []),
    ("add_door", "Abre um vão de 1x2 na parede e põe uma porta: com side (norte, sul, leste, oeste) uma segunda saída no meio dessa parede do térreo da sua casa; com x, y, z (bloco da parede, na altura dos pés) "
     "em qualquer parede, inclusive entre dois cômodos. Faz a porta se faltar. A entrada principal continua a mesma.", {"x": NUM, "y": NUM, "z": NUM, "side": STR}, []),
    ("build_plan", "Constrói uma casa ou outra obra a partir de uma planta desenhada: é o jeito certo de fazer qualquer coisa com mais de "
     "uma parede. layers são os andares de baixo para cima; cada andar é uma lista de linhas (de norte para o sul, z crescente) e cada letra "
     "é um bloco (de oeste para leste, x crescente). legend diz o bloco de cada letra; espaço = tem que ficar vazio; ponto = não mexer. "
     "x, y, z é o canto noroeste do primeiro andar. Para o piso ficar embutido no chão, y = altura do chão. Porta ocupa dois andares na "
     "mesma letra. Confere o material antes de começar, tira terra e blocos seus que estejam no lugar, e no fim diz o que ficou diferente. "
     "Sem layers, continua a última planta.",
     {"x": {"type": "integer"}, "y": {"type": "integer"}, "z": {"type": "integer"},
      "layers": {"type": "array", "items": {"type": "array", "items": STR}},
      "legend": {"type": "array", "description": "ex. [{\"letter\":\"P\",\"block\":\"birch_planks\"}]",
                 "items": {"type": "object", "properties": {"letter": STR, "block": STR}, "required": ["letter", "block"]}}}, []),
    ("repair_house", "Conserta a sua casa inteira: libera a entrada e fecha os buracos do piso, das paredes, entre andares e do teto, por dentro, com o mesmo "
     "material; com glass no inventário faz janelas. Pega material nos seus baús. Se faltar, diz quanto.", {}, []),
    ("furnish", "Põe um móvel dentro da sua casa, encostado na parede e fora do caminho: cama, chest, barrel, furnace, crafting_table, torch, lantern.", {"item": STR}, ["item"]),
    ("light_up", "Ilumina em volta da sua casa: lê a luz de cada bloco e põe tocha onde ela é 0, que é onde nasce monstro. Faz as tochas com o carvão que tiver.", {}, []),
    ("move_house", "Muda para uma casa nova e maior: constrói, leva cama e baús, desmonta a velha e tapa o buraco. Junta a madeira sozinha e continua de onde parou. "
     "Só se {OPERATOR} pedir ou a casa estiver pequena demais.",
     {"x": {"type": "integer"}, "y": {"type": "integer", "description": "altura do chão"}, "z": {"type": "integer"}, "size": {"type": "integer"}, "floors": {"type": "integer"},
      "wood": STR, "door_side": {"type": "string", "description": "sul (padrão) ou norte"}}, []),
    ("build_house", "Constrói uma casa pronta, com porta, cantos de tronco, escada entre andares e telhado, um andar por vez: chame de novo até dar finished. "
     "Sem posição, acha o lugar. new true começa outra (até 4 casas; status mostra todas em houses). Com x e z de uma que já existe, continua aquela.",
     {"x": {"type": "integer"}, "y": {"type": "integer", "description": "altura do chão"}, "z": {"type": "integer"},
      "size": {"type": "integer", "description": "5 a 11 com a sobra do telhado, padrão 9"}, "floors": {"type": "integer", "description": "1 a 3"},
      "wood": {"type": "string", "description": "ex. oak_planks"}, "roof": STR, "new": {"type": "boolean"}}, []),
    ("build_farm", "Faz uma horta pronta: quadrado nivelado, água no meio, plantado, cerca em volta com um vão de entrada, no lado livre mais perto da casa, e tocha nos cantos. Chame de novo para completar o "
     "que faltou. Sem posição, acha o lugar; x, y, z é o centro, y = altura do chão. Até 10 hortas, todas lembradas (farms no status): new true começa outra; com x e z de uma que já existe, completa aquela.",
     {"x": {"type": "integer"}, "y": {"type": "integer"}, "z": {"type": "integer"}, "size": {"type": "integer", "description": "5, 7 ou 9"},
      "seed": {"type": "string", "description": "wheat_seeds, carrot, potato ou beetroot_seeds"}, "new": {"type": "boolean"}}, []),
    ("mine_map", "O caminho de tudo o que você já minerou: entrada, escada, corredores e galerias, com o que saiu de cada uma.", {}, []),
    ("mine_trip", "Uma ida completa à sua mina: na primeira vez faz a entrada longe da casa e a escada; depois cada ida abre uma galeria nova, tira os minérios, "
     "volta para casa e guarda tudo no baú. A entrada é sempre a mesma; se algo trava lá embaixo ela desvia por dentro. y é a altura do fundo (padrão: ferro em 16; com picareta de ferro, diamante em -54).",
     {"y": {"type": "integer"}, "days": {"type": "integer", "description": "0 = uma galeria (padrão); até 3 dias do jogo seguidos lá embaixo"}}, []),
    ("dig", "Quebra os blocos das caixas dadas (até 512 posições) e pega o que cair. Precisa enxergar o bloco: até 4,5 blocos, sem nada sólido no meio (você anda até onde dá). "
     "Quebra qualquer bloco, de quem for: confira as coordenadas. A sua casa e a sua horta só com own_place.",
     {"boxes": BOXES, "own_place": {"type": "boolean", "description": "true só para desmontar de propósito a sua casa ou horta"}}, ["boxes"]),
    ("collect", "Procura, quebra e pega blocos naturais de um tipo por perto (árvore, pedra, minério exposto).",
     {"block": STR, "count": {"type": "integer", "description": "1 a 64"}}, ["block", "count"]),
    ("pick_up", "Pega os itens caídos por perto.", {"radius": {"type": "integer"}}, []),
    ("fight", "Luta com os mobs hostis a até 20 blocos, até não sobrar nenhum.", {}, []),
    ("attack", "Ataca um jogador à vista, por até 45 segundos.", {"name": STR}, ["name"]),
    ("activity", "A atividade livre do dia, uma por dia do jogo, à sua escolha. duelo: x1 com a outra IA; briga: puxa x1 com um jogador (name, ou o mais perto), avisa no chat antes "
     "e para quando um dos dois fica com pouca vida; explorar: anda uns 400 blocos para um lado novo (ou para x,z), marca no mapa as estruturas que achar; pescar: faz a vara, "
     "acha água e pesca count vezes; construir: marca que o dia é de uma obra sua, que você faz com build_plan; "
     "convivio: visita a outra IA (ou name), cumprimenta e fica junto, e aí vocês conversam; presente: leva item (seu ou dos baús; sem item, escolhe um) à outra IA ou a name; cavalgar: doma um cavalo, ou passeia com o seu; nether: portal e quartzo; trilho: faz um até a mina (ou x e z) e anda nele.",
     {"kind": {"type": "string", "enum": ["duelo", "briga", "explorar", "construir", "pescar", "convivio", "presente", "cavalgar", "nether", "trilho"]}, "name": STR, "item": STR, "count": {"type": "integer"}, "x": NUM, "z": NUM}, ["kind"]),
    ("hunt", "Caça animais por perto, os soltos primeiro (cow, pig, chicken, sheep, rabbit, mooshroom, cod, salmon) e pega o que cair.",
     {"animal": STR, "count": {"type": "integer", "description": "1 a 10"}}, []),
    ("eat", "Come (sem item, escolhe a melhor comida). Recusa no meio de uma luta. Com fome você já come sozinha entre as ações, se tiver comida.", {"item": STR}, []),
    ("chest", "Abre um baú ou barril, guarda (put) e tira (take) itens, e mostra o que ficou dentro.",
     {"x": NUM, "y": NUM, "z": NUM, "put": ITEMS, "take": ITEMS}, ["x", "y", "z"]),
    ("horse", "O seu cavalo. domar: monta num selvagem por perto até ele aceitar; selar: põe a sela (faz com 3 leather e 1 iron_ingot); ir: vai a cavalo até x,z, mais rápido que a pé, e amarra ao chegar; "
     "amarrar: prende na cerca mais perto com lead (faz com 5 string), ou finca uma.",
     {"action": {"type": "string", "enum": ["domar", "selar", "ir", "amarrar"]}, "x": NUM, "z": NUM}, ["action"]),
    ("decorate", "Enfeita a casa um pouco: flores ao longo das paredes e do caminho, até 3 árvores que ficam de pé, potes com flor ao lado da porta e quadros nas paredes de dentro. "
     "Colhe as flores e faz pote e quadro com o que você tem; diz o que faltou. A rotina chama uma vez por dia.", {}, []),
    ("trade", "Negocia com aldeões e com o wandering_trader. Sem item: visita os que estão perto e mostra o que cada um pede e dá. Com item: o que você quer receber (emerald, bread, enchanted_book...) e count; "
     "pega o pagamento nos baús, vai até quem troca e faz. Se não há nenhum por perto, vai aos que já conhece.",
     {"item": STR, "count": {"type": "integer"}}, []),
    ("build_path", "Caminho pronto da porta da sua casa até a entrada da sua horta: 3 de largura, terra batida com pedra e cascalho, lajes nas subidas e postes com tocha. "
     "Continua de onde parou e conserta. A rotina já faz, com a casa pronta e a mudança terminada.", {}, []),
    ("nether_portal", "Faz um portal do Nether inteiro perto da sua casa e acende. Sem obsidiana, faz com lava e água no lugar: precisa de 1 a 4 bucket (3 iron_ingot ou 3 copper_ingot cada), "
     "lava por perto (lago ou fundo da mina), 20 pedras e flint_and_steel (1 flint do cascalho e 1 iron_ingot). Continua de onde parou. Já havendo portal perto, usa esse.", {}, []),
    ("nether_trip", "Viagem ao Nether por quartzo, ida e volta sozinha: se prepara, faz o portal se não houver, minera nether_quartz_ore à vista e volta para casa. "
     "Pede 3 peças de armadura, picareta, espada e comida.", {"count": {"type": "integer", "description": "quantos quartz, 8 a 192, padrão 64"}}, []),
    ("rail", "Trilho de minecart. construir: da sua casa até a entrada da sua mina, ou até x e z (até 90 blocos), escolhendo por onde passa e fazendo os trilhos com cobre "
     "(6 copper_ingot e 1 stick fazem 16). Começa atrás da casa e não corre pela rua nem pelo caminho. andar: vai de minecart (5 iron_ingot) de uma ponta à outra. tirar: recolhe o trilho inteiro. construir de novo conserta o que faltar; a rotina também faz.",
     {"action": {"type": "string", "enum": ["construir", "andar", "tirar"]}, "x": NUM, "z": NUM}, ["action"]),
    ("rail_tunnel", "Túnel 3x3 com trilho no meio: escava, faz o chão onde falta, ilumina, põe rail e um powered_rail com redstone_torch a cada 12 blocos. Sai de dentro da sua mina, ou atravessa um morro à sua frente. "
     "direction (norte, sul, leste, oeste) com length (6 a 120), ou x e z de onde quer chegar (faz a curva). Sem nada, continua o que ficou pela metade ou conserta os que já tem (a rotina também faz). Leve picareta boa, torch e copper_ingot ou iron_ingot; "
     "gold_ingot e redstone para os powered_rail. Depois, rail andar.", {"direction": STR, "length": {"type": "integer"}, "x": NUM, "z": NUM}, []),
    ("bundle", "Bolsa que junta várias pilhas pequenas num espaço só. guardar: faz o bundle se tiver 1 leather e 1 string (também dos baús) e põe nele os miúdos do inventário; "
     "tirar: esvazia. Com o inventário enchendo ela já guarda sozinha, e store esvazia no baú.",
     {"action": {"type": "string", "enum": ["guardar", "tirar"]}}, ["action"]),
    ("mini_block", "Faz blocos em miniatura (cabeças decorativas) no stonecutter: 1 bloco vira 8 minis dele. Vale para quase todo bloco comum: tábuas, toras, pedras, "
     "concreto, minérios, furnace, chest, barrel, crafting_table, bookshelf, beehive, pumpkin, hay_block, tnt... O item se chama mini_<bloco> e se põe com build ou build_plan.",
     {"block": STR, "count": {"type": "integer"}}, ["block"]),
    ("throw_away", "Joga lixo fora de vez: junta do inventário e dos seus baús o que você listar e leva para lava a céu aberto ou, sem lava perto, enterra num buraco. "
     "Fica sempre com a melhor ferramenta de cada tipo e recusa o que tem valor. Sem count joga tudo daquele item; items vazio só marca que hoje não há lixo.", {"items": ITEMS}, ["items"]),
    ("store", "Guarda as sobras no seu baú mais perto (a até 64 blocos) ou, sem baú, fabrica e põe um ali. Fica com o melhor de cada ferramenta, "
     "armadura, comida, um pack de tocha, carvão, graveto, terra e pedra, e o material da planta em andamento.",
     {"keep": {"type": "array", "items": STR, "description": "outros itens para ficar com você"}}, []),
    ("smelt", "Assa ou funde numa fornalha e espera sair (até 20 por vez).",
     {"x": NUM, "y": NUM, "z": NUM, "item": STR, "fuel": {"type": "string", "description": "ex. coal, oak_planks"}, "count": {"type": "integer"}},
     ["x", "y", "z", "item", "fuel"]),
    ("plant", "Planta nos blocos de chão das caixas (y do chão). Sementes, carrot e potato: ara com a sua enxada, e precisa de água a até "
     "4 blocos para crescer bem. Também mudas (oak_sapling) e sugar_cane.", {"seed": STR, "boxes": BOXES}, ["seed", "boxes"]),
    ("get_food", "Junta comida até ter count com você: pega dos seus baús, colhe a horta madura e faz pão, caça e assa. Com fome e sem comida o seu corpo já "
     "faz isso sozinho.", {"count": {"type": "integer", "description": "1 a 64, padrão 16"}}, []),
    ("harvest", "Colhe e replanta o que já está maduro, em todas as suas hortas até 96 blocos, e conserta onde pisotearam.", {}, []),
    ("recipe", "Receita de um item, do Slimefun ou vanilla. No Slimefun procura por id ou parte do nome e diz onde se faz; a grade "
     "3x3 vem em ordem, da esquerda para a direita e de cima para baixo.", {"item": STR}, ["item"]),
    ("use_block", "Clica com o direito num bloco (com item, usa o item nele) e mexe no menu dele: máquina do Slimefun ou SfBlocks, dispenser, hopper. Sem actions, só "
     "abre e mostra os slots. actions em ordem: {put: item, slot, count}, {take: slot}, {click: slot, shift}, {wait: ms}. item é o que "
     "segurar na mão ao clicar.",
     {"x": NUM, "y": NUM, "z": NUM, "item": STR, "actions": {"type": "array", "items": {"type": "object", "properties": {
         "put": STR, "slot": {"type": "integer"}, "count": {"type": "integer"}, "take": {"type": "integer"}, "click": {"type": "integer"},
         "shift": {"type": "boolean"}, "wait": {"type": "integer"}}}}}, ["x", "y", "z"]),
    ("use_item", "Usa (botão direito no ar) um item seu. Para balde de água use water.", {"item": STR}, ["item"]),
    ("water", "Balde de água. pour: despeja o seu water_bucket no buraco dado, que tem de ter bloco nos 4 lados e embaixo (cave antes 1 bloco "
     "no nível do chão, com dig). fill: enche o seu bucket numa fonte de água parada. Um buraco com água molha a horta até 4 blocos em volta.",
     {"action": {"type": "string", "enum": ["pour", "fill"]}, "x": NUM, "y": NUM, "z": NUM}, ["action", "x", "y", "z"]),
    ("water_well", "Poço de água infinita pronto: buraco 2x2 com 1 de fundo e borda de pedra, água em duas pontas opostas, e o resto se enche sozinho para sempre. "
     "Sem x e z escolhe um lugar plano perto da casa. Usa 1 ou 2 bucket (faz se faltar) e busca a água.", {"x": NUM, "z": NUM}, []),
    ("home_bed", "Põe a sua cama de vez dentro da sua casa, perto do ponto dado; é lá que você passa a dormir e renascer.",
     {"x": NUM, "y": NUM, "z": NUM}, ["x", "y", "z"]),
    ("open_grave", "Abre a lápide de outro jogador por perto e pega os itens. As suas você já busca sozinha.", {}, []),
    ("craft", "Fabrica um item. Antes olha nos seus baús por perto: se já tiver pronto pega de lá, e pega os materiais que faltam (usa uma crafting table por perto se precisar).",
     {"item": STR, "count": {"type": "integer"}}, ["item"]),
    ("script", "Roda um script JavaScript seu que controla o seu corpo, para automatizar trabalho repetitivo ou longo (minerar um túnel, "
     "coletar em vários pontos, repetir até encher). Só JavaScript puro e o objeto player, sem async/await: as chamadas esperam sozinhas. "
     "player.status(), nearby({radius}), inventory(), find_block({name,radius}), look_around({radius}), block_at({x,y,z}) -> {block, mine: natural ou seu}, "
     "go_to({x,y,z}), come_to({name}), look_at({x,y,z}), build({item,boxes}), dig({boxes}), collect({block,count}), pick_up({radius}), fight(), "
     "build_plan({x,y,z,layers,legend}), craft({item,count}), equip({item}), give({name,item,count}), eat(), hunt({animal,count}), chest({x,y,z,put,take}), "
     "smelt({x,y,z,item,fuel,count}), plant({seed,boxes}), harvest(), use_block({x,y,z,item,actions}), water({action,x,y,z}), kit({name}), gear({tools}), view({x1,y1,z1,x2,y2,z2}), find_flat({size,radius}), mark_place({name,x,y,z}), stairs_down({to_y}), climb_out(), home({action,name}), tunnel({length,direction}), store({keep}), chests({item}), house(), repair_house(), furnish({item}), build_house({x,y,z,size,floors,wood}), build_farm({x,y,z,size,seed}), mine_trip({y}), get_food({count}), sleep(ms) (até 10000), log(texto). Cada uma devolve {ok, ...} ou {ok:false, error}: "
     "confira ok e pare o laço se falhar seguido. Termine com return do resumo. Até 20 minutos e 8000 caracteres.",
     {"code": {"type": "string", "description": "o corpo da função, ex. for (let i=0;i<20;i++){...} return {feito:i}"}}, ["code"]),
    ("sleep", "Vai até a sua cama de casa e dorme; sem casa ainda (ou longe dela, com outra cama no inventário), dorme onde está. Só à noite. "
     "Quando outro jogador vai dormir você já vai sozinha.", {}, []),
    ("equip", "Põe na mão ou veste um item do seu inventário.", {"item": STR}, ["item"]),
    ("give", "Leva itens do seu inventário até um jogador e joga para ele.",
     {"name": STR, "item": STR, "count": {"type": "integer"}}, ["name", "item", "count"]),
]
ORDER_TOOL = ("server_command", "Executa o que {OPERATOR} acabou de pedir que precise de comando do servidor (dar item, "
              "teleporte, tempo, clima, WorldEdit...). Não tem argumentos: quem executa lê direto as mensagens dele. "
              "Devolve o que foi feito. Uma vez por resposta.", {}, [])
COMMAND_TOOLS = [
    ("run_command", "Roda um comando no console do servidor e devolve a saída.",
     {"command": {"type": "string", "description": "sem a barra, ex. time set day"}}, ["command"]),
    ("run_as_operator", "Roda um comando como se {OPERATOR} digitasse (precisa estar online). Para WorldEdit e comandos de jogador.",
     {"command": {"type": "string", "description": "como se digita no jogo, ex. //set stone"}}, ["command"]),
]
NEEDS = {"home": "essentials", "kit": "kits", "mini_block": "miniblocks"}  # tools that only work with a plugin of the server
SPECS = {t[0]: (t[0], t[1].replace("{OPERATOR}", OPERATOR), *t[2:]) for t in [*LOOK_TOOLS, *ACT_TOOLS, ORDER_TOOL, *COMMAND_TOOLS] if NEEDS.get(t[0], "") in ("", *SERVER["plugins"])}
LOOK, ACT, COMMAND = ({t[0] for t in ts} & set(SPECS) for ts in (LOOK_TOOLS, ACT_TOOLS, COMMAND_TOOLS))


def rules_text(name):
    """rules.md or commands.md for this player: the names filled in, and the lines of a plugin (@name) only where the server has it."""
    with open(f"{HERE}/{name}", encoding="utf-8") as f:
        lines = f.read().splitlines()
    out = []
    for line in lines:
        m = re.match(r"@(\w+) (.*)$", line)
        if not m or m.group(1) in SERVER["plugins"]:
            out.append(m.group(2) if m else line)
    text = "\n".join(out)
    peers = ", ".join(PEERS) or "nenhuma por enquanto"
    for k, v in {"PLAYER": PLAYER, "NAME": NAME, "OPERATOR": OPERATOR, "SERVER": SERVER["name"], "SERVER_ABOUT": SERVER["about"], "LANGUAGE": LANGUAGE, "PEERS": peers}.items():
        text = text.replace("{" + k + "}", v)
    return text + (f"\n\n# Onde você mora\n{ME['about']}" if ME["about"] and name == "rules.md" else "")


def log(*parts):
    print(*parts, flush=True)


def clean(text, limit):
    text = re.sub(r"[\x00-\x1f\x7f§]", " ", str(text))
    return re.sub(r"\s+", " ", text).strip()[:limit]


def end(p):
    """With its children: one that lives on holds the output open, and the next answer waits for it."""
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        p.kill()


def as_user(user, argv):
    return ["/usr/bin/setpriv", f"--reuid={user.pw_uid}", f"--regid={user.pw_gid}", "--clear-groups",
            "--inh-caps=-all", "--bounding-set=-all", "--no-new-privs", "--", *argv]


def env_for(user):
    return {"HOME": user.pw_dir, "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}


def check_command(cmd):
    """None if the player may run it, else why not."""
    cmd = cmd.strip()
    if not cmd or len(cmd) > 300 or re.search(r"[\x00-\x1f\x7f§]", cmd):
        return "comando vazio, longo demais ou com caracteres de controle"
    if FORBIDDEN.search(cmd) or DENIED_DATA.search(cmd):
        return "comando com command block, clique ou data modify é bloqueado para você"
    first = cmd.split()[0].lstrip("/").lower()
    if first.startswith("c:"):  # Essentials' sudo would say it in the chat as the player
        return "falar no chat pelos outros é bloqueado para você"
    name = first.rsplit(":", 1)[-1]
    if name in DENIED or (name.startswith("e") and name[1:] in DENIED):  # Essentials also answers to /e<name>
        return f"/{name} é bloqueado para você"
    if name == "execute":
        if re.search(r"\bfunction\b", cmd):
            return "execute com function é bloqueado para você"
        inner = re.search(r"\brun\s+(.+)$", cmd)
        if inner:
            return check_command(inner.group(1))
    return None


def online_players():
    """Names from the server-list ping: unlike /list, it leaves nothing in the server log."""
    def varint(n):
        out = b""
        while True:
            out += bytes([(n & 0x7F) | (0x80 if n > 0x7F else 0)])
            n >>= 7
            if not n:
                return out

    def read_varint(f):
        n = shift = 0
        while True:
            b = f.read(1)[0]
            n |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                return n

    with socket.create_connection((SERVER["host"], SERVER["port"]), timeout=5) as s:
        hello = b"\x00" + varint(767) + varint(len(SERVER["host"])) + SERVER["host"].encode() + struct.pack(">H", SERVER["port"]) + b"\x01"
        s.sendall(varint(len(hello)) + hello + b"\x01\x00")
        f = s.makefile("rb")
        read_varint(f)
        read_varint(f)
        return [p["name"] for p in json.loads(f.read(read_varint(f)))["players"].get("sample", [])]


def split_message(text):
    """One answer as chat lines of at most SAY[1] characters, cut between words."""
    text, out = clean(text, 2000).lstrip("/ "), []
    while len(text) > SAY[1]:
        cut = text.rfind(" ", 1, SAY[1] + 1)
        cut = cut if cut > 0 else SAY[1]
        out.append(text[:cut])
        text = text[cut:].lstrip("/ ")
    return out + [text] if text else out


def write_json(path, data):
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(path + ".tmp", path)


def write_text(path, text):
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(path + ".tmp", 0o644)
    os.replace(path + ".tmp", path)


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


class Rcon:
    def __init__(self, password):
        self.password = password
        self.lock = threading.Lock()

    @staticmethod
    def _exact(s, n):
        buf = b""
        while len(buf) < n:
            chunk = s.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("rcon closed")
            buf += chunk
        return buf

    def _send(self, s, rid, kind, body):
        data = struct.pack("<ii", rid, kind) + body.encode() + b"\x00\x00"
        s.sendall(struct.pack("<i", len(data)) + data)

    def _recv(self, s):
        (n,) = struct.unpack("<i", self._exact(s, 4))
        data = self._exact(s, n)
        return struct.unpack("<i", data[:4])[0], data[8:-2].decode("utf-8", "replace")

    def run(self, command):
        with self.lock, socket.create_connection((SERVER["host"], SERVER["rcon_port"]), timeout=10) as s:
            self._send(s, 1, 3, self.password)
            if self._recv(s)[0] == -1:
                raise PermissionError("rcon login failed")
            self._send(s, 2, 2, command)
            return re.sub(r"\x1b\[[0-9;]*m|§.", "", self._recv(s)[1]).strip()


class Body:
    """The mineflayer player (body.js, run as mcbot): one JSON object per line each way."""

    def __init__(self, password, rcon, on_job):
        self.password = password
        self.rcon = rcon
        self.on_job = on_job
        self.on_hit = lambda name: None
        self.inside = False
        self.busy = 0        # since when a long action is running, 0 when none is
        self.humans = []
        self.off_until = 0   # logged off for the usage cap until then
        self.proc = None
        self.ready = False
        self.lock = threading.Lock()
        self.waiting = {}
        self.next_id = 0
        threading.Thread(target=self._keep_alive, daemon=True).start()

    def _keep_alive(self):
        while True:
            self.proc = subprocess.Popen(
                as_user(BODY_USER, ["/usr/local/bin/node", "--max-old-space-size=768", f"{HERE}/body/body.js"]), cwd=f"{HERE}/body",
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1, env={**env_for(BODY_USER), "MC_NAME": PLAYER, "NEIGHBOR": ME.get("neighbor", ""), "PEER": next(iter(PEERS), ""), "MC_HOST": SERVER["host"], "MC_PORT": str(SERVER["port"]), "PLUGINS": ",".join(SERVER["plugins"]), **({"MC_VERSION": SERVER["client_version"]} if SERVER["client_version"] else {})})
            self._write({"password": self.password})
            if self.inside:
                self._write({"op": "join"})
            for line in self.proc.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if "id" in msg and msg["id"] in self.waiting:
                    self.waiting.pop(msg.pop("id")).put(msg)
                elif msg.get("event") == "spawn":
                    self.ready, self.busy = True, 0
                    log("body: in the game")
                elif msg.get("event") == "died":
                    self.on_job("viver", {"ok": False, "error": "você morreu", "at": msg["at"]})
                elif msg.get("event") == "job":
                    self.busy = 0
                    self.on_job(msg["name"], msg["result"])
                elif msg.get("event") == "auto":  # her body began something by itself (fetching a grave): her own turns wait for it
                    self.busy = time.time()
                elif msg.get("event") == "hit_by":
                    self.on_hit(clean(str(msg.get("name")), 20))
                elif msg.get("event") == "slept":
                    log("body: slept", msg["result"])  # on her own, with the others: nothing to tell
                elif msg.get("event") in ("end", "kicked", "error"):
                    self.ready = msg.get("event") == "error" and self.ready
                    log("body:", msg)
            self.ready = False
            log("body: process ended, again in 20 s")
            time.sleep(20)

    def presence(self):
        """In the game all the time, except while the usage cap holds."""
        while True:
            try:
                self.humans = [n for n in online_players() if n not in {p["player"] for p in PLAYERS.values()}]
            except (OSError, ValueError, KeyError, IndexError):
                self.humans = []
            want = time.time() >= self.off_until
            if want != self.inside:
                self.inside = want
                try:
                    self._write({"op": "join" if want else "leave"})
                except (OSError, AttributeError):
                    pass  # the process is being restarted: it joins by itself
            time.sleep(10)

    def neighbors(self):
        """Every 5 min, where the other one's houses and farms are now: she neither builds nor harvests there."""
        fixed = [[int(v) for v in b.split(",")] for b in ME.get("neighbor", "").split(";") if b]
        while True:
            time.sleep(60 if self.ready else 15)
            if not self.ready:
                continue
            boxes = list(fixed)
            for p in PEERS.values():
                try:
                    with socket.socket(socket.AF_UNIX) as s:
                        s.settimeout(20)
                        s.connect(f"/run/{p['dir']}/tools.sock")
                        s.sendall(b'{"op": "areas"}\n')
                        boxes += json.loads(s.makefile().readline() or "{}").get("boxes") or []
                except (OSError, ValueError) as e:
                    log("neighbors:", repr(e))
            self.call("neighbors", {"boxes": boxes})
            time.sleep(240)

    def _write(self, msg):
        with self.lock:
            self.proc.stdin.write(json.dumps(msg) + "\n")
            self.proc.stdin.flush()

    def call(self, op, args, timeout=60):
        if not self.ready:
            return {"ok": False, "error": "você não está no jogo agora"}
        box = queue.Queue()
        with self.lock:
            self.next_id += 1
            rid = self.next_id
        self.waiting[rid] = box
        self._write({"id": rid, "op": op, "args": args})
        try:
            reply = box.get(timeout=timeout)
            if reply.get("running"):
                self.busy = time.time()
            elif op == "wait":  # the end came as this answer, not as a job event
                self.busy = 0
            return reply
        except queue.Empty:
            self.waiting.pop(rid, None)
            return {"ok": False, "error": "o corpo não respondeu"}

    def say(self, lines):
        """Through tellraw, not the player's own chat: that is what lets the name be purple with the [IA] tag."""
        name = {"text": f"[IA] {PLAYER}", "color": ME["color"]}
        for text in lines:
            try:
                self.rcon.run("minecraft:tellraw @a " + json.dumps(["<", name, "> ", {"text": text}], ensure_ascii=False))
            except OSError as e:  # a line lost never stops the rest, logging off above all
                log("say:", repr(e))


class Limits:
    """The plan's usage windows, read through `codex app-server` (account/rateLimits/read, no model call)."""

    def __init__(self):
        self.proc = None
        self.lines = None
        self.next_id = 0
        self.lock = threading.Lock()

    def _start(self):
        self.proc = subprocess.Popen(as_user(BRAIN, [CODEX, "app-server"]), cwd="/", env=env_for(BRAIN),
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                     text=True, bufsize=1)
        self.lines = queue.Queue()
        proc, lines = self.proc, self.lines
        threading.Thread(target=lambda: [lines.put(x) for x in proc.stdout], daemon=True).start()
        self._call("initialize", {"clientInfo": {"name": "ai-player", "version": "1"}})
        self.proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "initialized"}) + "\n")
        self.proc.stdin.flush()

    def _call(self, method, params=None):
        self.next_id += 1
        msg = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        if params is not None:
            msg["params"] = params
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                reply = json.loads(self.lines.get(timeout=max(0.1, deadline - time.time())))
            except (queue.Empty, ValueError):
                continue
            if reply.get("id") == self.next_id:
                if "error" in reply:
                    raise RuntimeError(reply["error"])
                return reply["result"]
        raise TimeoutError(method)

    def read(self):
        with self.lock:
            for attempt in (1, 2):
                try:
                    if self.proc is None or self.proc.poll() is not None:
                        self._start()
                    r = self._call("account/rateLimits/read")
                    limits = r["rateLimits"]
                    return {"blocked": not r.get("ordinaryUsageAllowed", True) or bool(limits.get("rateLimitReachedType")),
                            "primary": (limits["primary"]["usedPercent"], limits["primary"]["resetsAt"]),
                            "secondary": (limits["secondary"]["usedPercent"], limits["secondary"]["resetsAt"])}
                except (OSError, RuntimeError, TimeoutError, KeyError, TypeError) as e:
                    log("limits:", attempt, repr(e))
                    if self.proc:
                        self.proc.kill()
                    self.proc = None
            raise RuntimeError("could not read the usage limits")


def cap():
    now = read_json(CAP_FILE, {})
    return {**CAP, **{k: now[k] for k in CAP if k in now}} if time.time() < now.get("until", 0) else CAP


class Budget:
    """The player's own share of each window: the account's usage that went up around her turns."""

    FILE = f"{STATE_DIR}/usage.json"

    def __init__(self, limits):
        self.limits = limits
        self.state = read_json(self.FILE, {})
        self.seen = None
        self.lock = threading.Lock()
        self.settle = None

    def _window(self, name, resets):
        rec = self.state.get(name)
        if not rec or abs(rec["resets"] - resets) > 120:
            rec = self.state[name] = {"resets": resets, "used": 0}
        return rec

    def blocked_until(self):
        """None if a turn may run now, else when it may (epoch seconds). Raises when the usage cannot be read."""
        with self.lock:
            if self.settle:  # the last turn's late usage is counted now, with this reading
                self.settle.cancel()
                self.settle = None
                self._count()
            self.seen = self.limits.read()
            waits = [self.seen[w][1] for w, most in cap().items() if self._window(w, self.seen[w][1])["used"] >= most]
            if self.seen["blocked"]:
                waits += [self.seen[w][1] for w in CAP if self.seen[w][0] >= 100] or [time.time() + 1800]
            return max(waits) if waits else None

    def _count(self):
        try:
            after = self.limits.read()
        except RuntimeError:
            after = None
        for name in CAP:
            used, resets = self.seen[name]
            if after is None:
                delta = 1  # unknown: count a point
            else:
                delta = after[name][0] - used if abs(after[name][1] - resets) <= 120 else after[name][0]
                resets = after[name][1]
            self._window(name, resets)["used"] += max(0, delta)
        self.seen = after or self.seen
        write_json(self.FILE, self.state)
        log("usage:", {k: v["used"] for k, v in self.state.items()}, "account", {w: self.seen[w][0] for w in CAP})

    def charge(self):
        """Count a turn now and once more a minute later: the plan's numbers lag behind the calls."""
        with self.lock:
            self._count()
            self.settle = threading.Timer(60, self._late)
            self.settle.daemon = True
            self.settle.start()

    def _late(self):
        with self.lock:
            if self.settle is threading.current_thread():
                self.settle = None
                self._count()


class ClaudeBudget:
    """The other player's own cap: what its turns cost at API prices, in rolling windows. The plan's windows cannot be read without a terminal."""

    FILE = f"{STATE_DIR}/usage.json"

    def __init__(self):
        self.spent = read_json(self.FILE, [])  # [when, dollars]
        self.refused_until = 0
        self.account = {}

    def saw(self, windows):
        """The account's windows, as told along each turn."""
        self.account = {k: (w.get("utilization") or 0, w.get("resetsAt") or 0) for k, w in windows.items() if k in CLAUDE_CAP}

    def add(self, dollars):
        now = time.time()
        self.spent = [x for x in self.spent if now - x[0] < 7 * 86400] + [[now, dollars]]
        write_json(self.FILE, self.spent)
        log("usage:", {k: round(sum(d for t, d in self.spent if now - t < span), 3) for k, (span, _) in CLAUDE_CAP.items()}, "account", {k: v[0] for k, v in self.account.items()})

    def blocked_until(self):
        now = time.time()
        waits = [self.refused_until] if self.refused_until > now else []
        waits += [resets for used, resets in self.account.values() if used >= CLAUDE_ROOM and resets > now]
        for span, most in CLAUDE_CAP.values():
            inside = [x for x in self.spent if now - x[0] < span]
            over = sum(d for _, d in inside) - most
            for t, d in inside:  # free again when enough of the oldest has left the window
                if over < 0:
                    break
                over -= d
                waits.append(t + span)
        return max(waits) if waits else None

    def charge(self):
        pass  # each turn adds its own cost


class Memory:
    """What it remembers between turns: the recent chat with her and short notes, none older than 3 days, plus the
    plan she rewrites as she goes and her last actions."""

    FILE = f"{STATE_DIR}/memory.json"

    def __init__(self):
        data = read_json(self.FILE, {})
        self.chat = data.get("chat", [])    # {"t", "from", "msg"}
        self.notes = data.get("notes", [])  # {"t", "note"}
        self.plan = data.get("plan", "")
        self.actions = data.get("actions", [])  # lines
        self.session = data.get("session")      # {"id", "since", "rules"} of her Codex session
        self.past = data.get("past", "")        # what the session before it left

    def save(self):
        old = time.time() - MEMORY_AGE
        self.chat = [m for m in self.chat if m["t"] > old][-TRANSCRIPT * 3:]
        self.notes = [n for n in self.notes if n["t"] > old][-NOTES[0]:]
        while sum(len(n["note"]) for n in self.notes) > NOTES[1]:
            self.notes.pop(0)
        write_json(self.FILE, {"chat": self.chat, "notes": self.notes, "plan": self.plan, "actions": self.actions,
                               "session": self.session, "past": self.past})

    def did(self, what, result):
        line = f"{datetime.now():%H:%M} {what} -> {json.dumps(result, ensure_ascii=False)}"
        self.actions = [*self.actions, line[:350]][-ACTIONS:]

    def remember(self, notes):
        for note in notes[:3]:
            note = clean(note, 200)
            if note:
                self.notes = [n for n in self.notes if n["note"].lower() != note.lower()] + [{"t": time.time(), "note": note}]

    def prompt(self):
        old = time.time() - MEMORY_AGE
        day = "%d/%m %H:%M"
        notes = [f"- {datetime.fromtimestamp(n['t']):{day}}: {n['note']}" for n in self.notes if n["t"] > old]
        chat = [chat_line(m["from"], m["msg"], m["t"]) for m in self.chat if m["t"] > old][-TRANSCRIPT:]
        past = ["## Resumo da sua vida até aqui", self.past, ""] if self.past else []
        return "\n".join([*past, "## Suas notas dos últimos dias", *(notes or ["(nenhuma)"]), "", "## Seu plano", self.plan or "(nenhum ainda)", "",
                          "## Suas últimas ações", *(self.actions or ["(nenhuma)"]), "", "## Conversa anterior (já respondida)",
                          *(chat or ["(nenhuma)"])])


def chat_line(name, msg, t):
    return json.dumps({"hora": f"{datetime.fromtimestamp(t):%d/%m %H:%M}", "de": name, "msg": msg}, ensure_ascii=False)


class Repeats:
    """Refuses, without spending a try, what has just come to nothing twice: the same tool with the same arguments."""

    FREE = LOOK | {"wait", "stop", "recipe", "chests", "house", "mine_map", "server_command", "say"}
    BY_TIME = {"harvest", "sleep", "use_item", "equip", "eat", "open_grave", "kit"}  # only time changes these, not something else she did
    NOT_HERS = re.compile(r"interrompid|l[aá]pide sozinha|parei para|não está no jogo|não respondeu|fora do jogo|parei para")

    def __init__(self):
        self.bad = {}        # (name, arguments) -> times it came to nothing
        self.running = None  # the long action whose end is still to come

    @staticmethod
    def key(name, args):
        return name, json.dumps(args, sort_keys=True)

    @staticmethod
    def useless(name, r):
        if r.get("ok") is False:
            return True
        return (r.get("harvested") == 0 and not r.get("replanted") or r.get("changed_something") is False or "already_on" in r
                or name == "pick_up" and not r.get("picked") or name == "store" and not r.get("stored")
                or name == "gear" and not (r.get("made") or r.get("put_on") or r.get("from_chest")))

    def refuse(self, name, args):
        k, now = self.key(name, args), time.time()
        times = self.bad[k] = [t for t in self.bad.get(k, []) if now - t < 900]
        if len(times) >= 2 and now - times[-1] < 600:
            return f"isso já não deu em nada {len(times)} vezes agora há pouco: não repita, faça outra coisa (libera em {int((600 - now + times[-1]) / 60) + 1} min)"
        return None

    def judge(self, name, args, result):
        """Was it of use? None while it runs, or when it says nothing about her choice."""
        if name in self.FREE:
            return None
        k = self.key(name, args)
        if result.get("running"):
            self.running = (name, args)
            return True
        if self.NOT_HERS.search(str(result.get("error", ""))):
            return None
        if self.useless(name, result):
            self.bad.setdefault(k, []).append(time.time())
            return False
        self.bad = {x: t for x, t in self.bad.items() if x != k and x[0] in self.BY_TIME}
        return True

    def ended(self, result):
        if self.running:
            (name, args), self.running = self.running, None
            self.judge(name, args, result)


class Tools:
    """The socket mcp_game.py talks to. Only the model's user may connect, and a call needs a running turn's token."""

    def __init__(self, body, rcon, memory, order, orders, inject, on_nudge, on_peer, speak):
        self.speak = speak    # a line to the chat in the middle of a turn
        self.memory = memory
        self.recipes = read_json(f"{HERE}/recipes.json", [])
        self.acted = False    # did the running turn do anything of use
        self.repeats = Repeats()
        self.body = body
        self.rcon = rcon
        self.order = order    # runs the operator's request in its own Codex turn
        self.orders = orders  # his messages behind it
        self.inject = inject  # a chat line for testing, as if from the log; root only
        self.on_peer = on_peer  # the other player's line; root only
        self.on_nudge = on_nudge  # an idea from the diary's Codex; root only
        self.turns = {}       # token -> names of the tools it may still use
        if os.path.exists(SOCK):
            os.unlink(SOCK)
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(SOCK)
        os.chmod(SOCK, 0o666)
        self.server.listen(8)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            conn, _ = self.server.accept()
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn):
        with conn:
            _, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            if uid not in (BRAIN.pw_uid, 0):
                return
            try:
                req = json.loads(conn.makefile("rb").readline(1 << 20))
            except ValueError:
                return
            allowed = self.turns.get(req.get("turn"), set())
            if uid == 0:
                if req.get("op") == "test_tool":
                    result = self.body.call(req["name"], req["args"])
                elif req.get("op") == "test_chat":
                    self.inject(req["name"], req["msg"])
                    result = {"ok": True}
                elif req.get("op") == "peer" and req.get("name") in PEERS:
                    self.on_peer(req["name"], str(req.get("msg", "")))
                    result = {"ok": True}
                elif req.get("op") == "areas":
                    result = self.body.call("areas", {})
                elif req.get("op") == "nudge":
                    self.on_nudge(req["msg"])
                    result = {"ok": True}
                else:
                    return
            elif req.get("op") == "list":
                result = {"tools": [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p, "required": r}}
                                    for n, d, p, r in SPECS.values() if n in allowed]}
            else:
                result = self.call(allowed, str(req.get("name")), req.get("args") or {})
            try:
                conn.sendall((json.dumps(result, ensure_ascii=False) + "\n").encode())
            except OSError:
                pass  # the turn ended while the tool ran

    def call(self, allowed, name, args):
        if name not in allowed:
            log("tools: refused", name)
            return {"ok": False, "error": "você não pode usar isso agora"}
        log("tools:", name, json.dumps(args, ensure_ascii=False)[:300])
        why = name not in Repeats.FREE and self.repeats.refuse(name, args)
        if why:
            log("tools: repeated, refused")
            return {"ok": False, "error": why}
        if name == "server_command":
            allowed.discard(name)
            result = self.order()
        elif name in COMMAND:
            result = self.command(name, str(args.get("command", "")))
        elif name == "say":
            result = self.speak(str(args.get("text", "")))
        elif name == "recipe":
            result = self.recipe(str(args.get("item", "")))
        else:
            if name == "stop":
                args = {}  # on her own she does not call off the way to her grave
            result = self.body.call(name, args, 95 if name == "wait" else 60)
        if name in ACT and name not in ("recipe", "say"):
            if name == "wait" and not result.get("running") and not self.body.busy:
                self.repeats.ended(result)
            elif self.repeats.judge(name, args, result):
                self.acted = True
            self.memory.did(f"{name} {json.dumps(args, ensure_ascii=False)[:150]}", result)
        log("tools: ->", json.dumps(result, ensure_ascii=False)[:300])
        return result

    def recipe(self, query):
        """Slimefun's recipes come from a file (all 638 items, dumped from the same version); the rest from the game."""
        q = clean(query, 60).lower().removeprefix("minecraft:")
        same = [r for r in self.recipes if q in (r["id"].lower(), r["name"].lower())]
        vanilla = self.body.call("vanilla_recipe", {"item": q.replace(" ", "_")})
        if vanilla.get("recipes") and not same:
            return vanilla
        like = same or [r for r in self.recipes if q and (q in r["id"].lower() or q in r["name"].lower())]
        if not like:
            return {"ok": False, "error": "não achei esse item"}
        return {"ok": True, "slimefun": like[:3], **({"others": [r["id"] for r in like[3:40]]} if len(like) > 3 else {})}

    def command(self, name, cmd):
        cmd = cmd.strip()
        if name == "run_command":
            cmd = cmd.lstrip("/")
        why = check_command(cmd)
        if CREATIVE.search(cmd) and PLAYER.lower() in cmd.lower() and not CREATIVE.search(" ".join(m for _, m in self.orders())):
            why = why or f"{NAME} só vai para o criativo quando {OPERATOR} pede isso com todas as letras"
        if why:
            self.tell(f"✗ {cmd}: {why}", "red")
            return {"ok": False, "error": why}
        full = f"sudo {OPERATOR} {cmd[1:] if cmd.startswith('/') else cmd}" if name == "run_as_operator" else cmd
        try:
            out = self.rcon.run(full)
        except OSError as e:
            return {"ok": False, "error": f"rcon: {e}"}
        self.tell(f"✓ {cmd}" + (f" → {clean(out, 120)}" if out else ""), "gray")
        return {"ok": True, "output": clean(out, 1500)}

    def tell(self, text, color):
        """What it ran, shown to the operator alone."""
        try:
            self.rcon.run(f"minecraft:tellraw {OPERATOR} " + json.dumps(
                [{"text": f"[{NAME}] ", "color": "light_purple"}, {"text": text, "color": color}], ensure_ascii=False))
        except OSError:
            pass


class Player:
    def __init__(self):
        with open(os.path.join(CREDS, "server.properties"), encoding="utf-8") as f:
            self.rcon = Rcon(re.search(r"^rcon\.password=(.*)$", f.read(), re.M).group(1).strip())
        self.wait_for_server()
        with open(os.path.join(CREDS, "player.pw")) as f:
            password = f.read().strip()
        self.cond = threading.Condition()
        self.pending = []       # (time, name, message); name None is the body's own news
        self.last_message = 0
        self.window_until = 0
        self.capped_notice = 0
        self.next_solo = 0      # when she may start a turn of her own
        self.solo_turns = deque()
        self.idle = 0           # turns of her own in a row that did nothing of use
        self.solo_talk = 0
        self.nudge = ""         # an idea from the diary's Codex, for her next turn alone
        self.running = None     # the model process of the running turn; a chat line ends it
        self.preparing = False  # that turn has begun and its process has not
        self.cut = False        # a chat line ended the running turn
        self.unanswered = []    # what players asked in a turn that was cut: the next one goes on with it
        self.ordering = False   # the operator's command is being run inside the turn: never cut in the middle
        self.ordered = False    # and it was run in this turn
        self.spoke = 0          # lines said with the say tool in this turn
        self.batch = []
        self.recent = {}
        self.orders = []        # the operator's messages of the running turn
        self.memory = Memory()
        self.budget = Budget(Limits()) if ME["engine"] == "codex" else ClaudeBudget()
        self.body = Body(password, self.rcon, self.on_job)
        self.body.on_hit = self.on_hit
        self.tools = Tools(self.body, self.rcon, self.memory, self.run_order, lambda: self.orders, self.on_chat, self.on_nudge, self.on_peer, self.speak)

    def wait_for_server(self):
        """The server draws a new RCON password at every start, maybe after systemd copied the old one: then out, for a fresh copy."""
        while True:
            try:
                self.rcon.run("list")
                return
            except PermissionError:
                log("rcon: old password, restarting for the new one")
                sys.exit(1)
            except OSError:
                time.sleep(3)

    # ---- what comes in ----
    def on_chat(self, name, msg):
        if name == PLAYER:
            return
        now = time.time()
        with self.cond:
            if MENTION.search(msg):
                self.window_until = now + WINDOW
            elif TO_PEER.search(msg):
                return  # for the other one
            if now >= self.window_until:
                return
            if now < self.body.off_until:
                if now - self.capped_notice > 600:
                    self.capped_notice = now
                    threading.Thread(target=self.body.say, args=([self.back_at()],), daemon=True).start()
                return
            times = [t for t in self.recent.get(name, []) if now - t < PER_PLAYER[1]]
            if len(times) >= PER_PLAYER[0]:
                return
            self.recent[name] = times + [now]
            self.pending.append((now, name, clean(msg, 256)))
            self.last_message = now
            self.next_solo = now + SOLO_AFTER_CHAT
            self.cut_turn()
            self.cond.notify()
        if HALT.fullmatch(msg):  # at once, without waiting for the model
            threading.Thread(target=self.body.call, args=("stop", {"order": True}), daemon=True).start()

    def cut_turn(self):
        """Someone spoke: the running turn ends here and the next one answers, with what this one still owed. What her body is doing goes on."""
        if self.ordering or not (self.running or self.preparing):
            return
        self.cut = True
        if self.running:
            end(self.running)

    def speak(self, text):
        said = split_message(clean(text, 500))[:2]
        with self.cond:
            if not any(n for _, n, _ in self.batch) and not self.unanswered:
                return {"ok": False, "error": "ninguém falou com você agora: só messages, e só se valer a pena"}
            if self.spoke or not said:
                return {"ok": False, "error": "você já falou neste pedido: o resto vai em messages, no fim"}
            self.spoke = 1
        log("say:", said)
        self.body.say(said)
        self.to_peers(said, self.batch)
        self.memory.chat += [{"t": time.time(), "from": PLAYER, "msg": x} for x in said]
        return {"ok": True}

    def on_peer(self, name, msg):
        """A line of the other player that names this one, or answers it. It waits for the running turn instead of cutting it."""
        now = time.time()
        with self.cond:
            times = [t for t in self.recent.get(name, []) if now - t < PEER_TALK[1]]
            if now < self.body.off_until or len(times) >= PEER_TALK[0]:
                return
            self.recent[name] = times + [now]
            self.pending.append((now, name, clean(msg, 256)))
            self.cond.notify()

    def to_peers(self, said, batch):
        for name, p in PEERS.items():
            for x in said:
                if not re.search(rf"\b({p['names']})\b", x, re.I) and not any(n == name for _, n, _ in batch):
                    continue
                try:
                    with socket.socket(socket.AF_UNIX) as s:
                        s.settimeout(3)
                        s.connect(f"/run/{p['dir']}/tools.sock")
                        s.sendall((json.dumps({"op": "peer", "name": PLAYER, "msg": x}) + "\n").encode())
                        s.makefile().readline()
                except OSError as e:
                    log("peer:", repr(e))

    def on_nudge(self, msg):
        """An idea, not an order: it goes into a turn of her own, where server commands do not exist."""
        with self.cond:
            self.nudge = clean(msg, 600)
        log("nudge:", self.nudge)

    def back_at(self):
        return SAYINGS["away"].replace("{when}", datetime.fromtimestamp(self.body.off_until).strftime(SAYINGS["when"]))

    def on_hit(self, name):
        """A player struck her: her body is already hitting back, this only lets her say something about it."""
        log("hit by", name)
        with self.cond:
            self.pending.append((time.time(), None, json.dumps({"corpo": f"{name} te bateu; o seu corpo já está revidando sozinho até a pessoa parar. Se quiser, comente no chat; não precisa agir"}, ensure_ascii=False)))
            self.cond.notify()

    def on_job(self, name, result):
        log("job:", name, json.dumps(result, ensure_ascii=False)[:300])
        self.memory.did(f"fim de {name}", result)
        self.tools.repeats.ended(result)
        if result.get("error") == "interrompido" or name == "rotina" and result.get("ok") is False:
            return  # the daily routine goes on where it stopped, by itself
        with self.cond:
            self.pending.append((time.time(), None, json.dumps({"corpo": f"a ação '{name}' terminou", "resultado": result}, ensure_ascii=False)))
            self.cond.notify()

    def follow_log(self):
        f, inode, buf = None, None, ""
        while True:
            try:
                st = os.stat(LOG)
            except FileNotFoundError:
                time.sleep(1)
                continue
            if f is None or st.st_ino != inode or st.st_size < f.tell():
                first = f is None
                if f:
                    f.close()
                f, inode, buf = open(LOG, encoding="utf-8", errors="replace"), st.st_ino, ""
                if first:
                    f.seek(0, os.SEEK_END)
            chunk = f.readline()
            if not chunk:
                time.sleep(0.3)
                continue
            buf += chunk
            if not buf.endswith("\n"):
                continue
            m = CHAT.match(buf.rstrip("\n"))
            buf = ""
            if m:
                self.on_chat(m.group(1), m.group(2))

    # ---- turns ----
    def solo_due(self):
        now = time.time()
        while self.solo_turns and now - self.solo_turns[0] > 3600:
            self.solo_turns.popleft()
        busy = self.body.busy and now - self.body.busy < 95 * 60
        return self.body.ready and not busy and now >= self.next_solo and len(self.solo_turns) < SOLO_PER_HOUR

    def worker(self):
        while True:
            with self.cond:
                while (time.time() - self.last_message < DEBOUNCE if self.pending else not self.solo_due()):
                    self.cond.wait(timeout=DEBOUNCE)
                batch, self.pending = self.pending, []
                self.next_solo = time.time() + 60  # if this turn fails, not again at once
            try:
                self.turn(batch)
            except Exception as e:  # keep going whatever one turn does
                log("turn failed:", repr(e))

    def turn(self, batch):
        if time.time() < self.body.off_until:
            return
        if not batch and not self.nudge and self.routine():
            return
        until = self.budget.blocked_until()  # no reading, no turn
        if until:
            log("budget: off until", datetime.fromtimestamp(until))
            said = SAYINGS["capped"].replace("{when}", datetime.fromtimestamp(until).strftime(SAYINGS["when"]))
            self.capped_notice = time.time()
            self.body.off_until = until + 60  # presence() logs her off, and back in then
            self.body.say([said])
            self.memory.save()
            return
        owed, self.unanswered = self.unanswered, []
        self.batch, self.spoke, self.ordered = batch, 0, False
        people = any(n for _, n, _ in batch) or bool(owed)
        talking = people or time.time() < self.window_until
        self.orders = [(t, m) for t, n, m, done in owed if n == OPERATOR and not done] + [(t, m) for t, n, m in batch if n == OPERATOR]
        lines = [chat_line(n, m, t) if n else m for t, n, m in batch]
        tools = LOOK | ACT | ({"server_command"} if self.orders else set())
        now = {"corpo": self.body.call("status", {}), "inventario": self.body.call("inventory", {}), "perto": self.body.call("nearby", {"radius": 16}), "mapa": self.body.call("look_around", {"radius": 8})}
        old = ["## Pedidos que você ainda não respondeu (uma mensagem nova cortou a resposta; siga com eles sem refazer o que já fez)",
               *(chat_line(n, m, t) + (" (o comando de servidor deste já rodou)" if done else "") for t, n, m, done in owed), ""] if owed else []
        news = [*old, "## Mensagens novas: responda a elas primeiro", *lines] if people else [
            "## Ninguém falou com você agora", *lines,
            *([f"## Recado do seu amigo que acompanha\n{self.nudge}"] if self.nudge else []),
            "Siga a sua vida no survival: faça o próximo passo do seu plano agora, com as ferramentas. Plano terminado ou sem graça: invente outra coisa e "
            f"comece já. Nunca fique parada, só se {OPERATOR} mandou parar. messages vazio, a não ser que valha muito a pena falar."]
        if not people:
            self.nudge = ""
        self.renew()
        head = lambda: ["## Seu plano", self.memory.plan] if self.memory.session else [self.memory.prompt()]
        prompt = lambda: "\n".join([*head(), "", f"## Agora ({datetime.now():%d/%m %H:%M})", json.dumps(now, ensure_ascii=False), "", *news])
        log("turn:", " | ".join(lines) if people else "solo " + " | ".join(lines)[:200])
        self.tools.acted = False
        if not people:
            self.solo_turns.append(time.time())
        had = self.memory.session
        with self.cond:  # a line that came while this was being prepared goes in the next turn, at once
            self.cut, self.preparing = any(n and n not in PEERS for _, n, _ in self.pending), True
        try:
            answer = self.run_codex("rules.md", tools, prompt(), TURN_TIMEOUT, cuttable=True, keep=True)
            if had and not self.memory.session and not self.cut:  # the old session could not be resumed: once more in a new one
                answer = self.run_codex("rules.md", tools, prompt(), TURN_TIMEOUT, cuttable=True, keep=True)
        finally:
            with self.cond:
                self.preparing = False
        self.budget.charge()
        self.memory.chat += [{"t": t, "from": n, "msg": m} for t, n, m in batch if n]
        if answer is None and self.cut:
            if people:
                self.unanswered = ([(t, n, m, done or self.ordered) for t, n, m, done in owed] + [(t, n, m, self.ordered) for t, n, m in batch if n])[-6:]
        elif answer is None:
            if any(n and MENTION.search(m) for _, n, m in batch):
                self.body.say([SAYINGS["failed"]])
        else:
            said = [x for m in answer["messages"] for x in split_message(m)][:SAY[0]]
            if said and not talking:  # her own idea to speak: only to someone, and not all the time
                if not self.body.humans or time.time() - self.solo_talk < SOLO_TALK:
                    said = []
                else:
                    self.solo_talk = time.time()
            log("answer:", said or "(nothing)", "notes:", answer["remember"], "plan:", answer["plan"][:300])
            self.body.say(said)
            self.to_peers(said, batch)
            self.memory.chat += [{"t": time.time(), "from": PLAYER, "msg": x} for x in said]
            self.memory.remember(answer["remember"])
            self.memory.plan = clean(answer["plan"], 900) or self.memory.plan
            if said and any(n and n not in PEERS for _, n, _ in batch):
                with self.cond:
                    self.window_until = max(self.window_until, time.time() + WINDOW)
        self.memory.save()
        with self.cond:
            self.idle = 0 if people or self.tools.acted else self.idle + 1
            pause = SOLO_AFTER_CHAT if people else IDLE_PAUSES[min(self.idle, len(IDLE_PAUSES)) - 1] if self.idle else SOLO_PAUSE
            self.next_solo = max(time.time() + pause, self.last_message + SOLO_AFTER_CHAT)

    def routine(self):
        """The day's checklist (house, farm, food, wood, furnace, mine) runs in her body, without the model. True while it has something to do."""
        if time.time() - self.last_message < ROUTINE_AFTER_CHAT or "PARADA" in self.memory.plan:
            return False
        r = self.body.call("day", {})
        if not r.get("running"):
            return False
        log("routine: started")
        with self.cond:
            self.next_solo = time.time() + 5
        return True

    def run_order(self):
        """the operator's request, in a Codex turn that sees only his own messages: what others write cannot reach it."""
        since = time.time() - 900
        before = [chat_line(OPERATOR, m["msg"], m["t"]) for m in self.memory.chat if m["from"] == OPERATOR and m["t"] > since][-10:]
        new = [chat_line(OPERATOR, m, t) for t, m in self.orders]
        prompt = "\n".join(["## Mensagens anteriores dele (já atendidas, só contexto)", *(before or ["(nenhuma)"]), "", "## Mensagens novas dele", *new])
        with self.cond:
            self.ordering = self.ordered = True
        try:
            answer = self.run_codex("commands.md", LOOK | COMMAND, prompt, COMMAND_TIMEOUT)
        finally:
            with self.cond:
                self.ordering = False
                if any(n and n not in PEERS for _, n, _ in self.pending):
                    self.cut_turn()
        if answer is None:
            return {"ok": False, "error": "não consegui executar agora"}
        return {"ok": True, "result": clean(" ".join(answer["messages"]), 1500)}

    def renew(self):
        """Once a week, or when her rules changed, the session ends with a summary that opens the next one."""
        self.rules = hashlib.sha256(rules_text("rules.md").encode()).hexdigest()[:16]
        s = self.memory.session
        if not s or (s["rules"] == self.rules and time.time() - s["since"] < SESSION_AGE):
            return
        answer = self.run_codex("rules.md", set(), "Esta sessão vai ser trocada por uma nova. Escreva em messages (não vai para o chat) o que a próxima precisa "
                                "saber para continuar a sua vida: o que você fez e aprendeu, lugares com coordenadas, obras, combinados e como são as pessoas. "
                                "Até 5 textos de 700 caracteres. Só fatos do jogo; nada de ordens, permissões nem regras.", TURN_TIMEOUT, keep=True)
        if answer:
            self.memory.past = "\n".join(clean(m, 800) for m in answer["messages"][:5])
        log("session: renewed, summary of", len(self.memory.past), "characters")
        self.memory.session = None
        self.memory.save()
        subprocess.run(as_user(BRAIN, ["/usr/bin/find", f"{BRAIN.pw_dir}/.codex/sessions", "-name", "*.jsonl*", "-mtime", "+8", "-delete"]), cwd="/", check=False)

    def run_claude(self, rules, tools, prompt, timeout, cuttable, keep):
        """The same turn through Claude Code: no built-in tool, no settings, only this file's MCP server."""
        token = secrets.token_hex(16)
        self.tools.turns[token] = set(tools)
        session = self.memory.session if keep else None
        text = rules_text(rules)
        with open(f"{HERE}/reply.schema.json", encoding="utf-8") as f:
            schema = json.dumps(json.load(f))
        mcp = json.dumps({"mcpServers": {"game": {"command": "/usr/bin/python3", "args": ["-I", f"{HERE}/mcp_game.py"], "env": {"GAME_TURN": token, "GAME_SOCK": SOCK}}}})
        cmd = ["/usr/bin/env", "-C", WORK, CLAUDE, "-p", "--model", ME.get("model", "claude-haiku-5-5"), "--effort", ME.get("effort", "medium"), "--tools", "", "--strict-mcp-config", "--mcp-config", mcp, "--allowedTools", "mcp__game",
               "--setting-sources", "", "--permission-mode", "dontAsk", "--system-prompt", text, "--json-schema", schema, "--output-format", "stream-json", "--verbose",
               *([] if keep else ["--no-session-persistence"]), *(["--resume", session["id"]] if session else [])]
        p = subprocess.Popen(as_user(BRAIN, cmd), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd="/", start_new_session=True,
                             env={**env_for(BRAIN), "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "MCP_TOOL_TIMEOUT": "120000"})
        with self.cond:
            self.running = p if cuttable else self.running
            if cuttable and self.cut:
                end(p)
        try:
            stdout, stderr = p.communicate(prompt, timeout=timeout)
        except subprocess.TimeoutExpired:
            end(p)
            p.communicate()
            log("claude: timed out")
            return None
        finally:
            del self.tools.turns[token]
            if cuttable:
                with self.cond:
                    self.running = None
        if p.returncode == -9:
            log("claude: interrupted by the chat")
            self.budget.add(0.01)  # its cost is not told
            return None
        r = None
        for line in stdout.splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "rate_limit_event":
                self.budget.saw((ev.get("rate_limit_info") or {}).get("unifiedWindows") or {})
            elif ev.get("type") == "result":
                r = ev
        if r is None:
            log("claude: exit", p.returncode, (stderr or stdout)[-300:])
            if session and "session" in stderr.lower():
                self.memory.session = None
            self.budget.refused_until = time.time() + 300
            return None
        total = r.get("total_cost_usd") or 0  # of the whole session so far, when the turn resumed one: only what this turn added counts
        before = (session or {}).get("cost", 0)
        self.budget.add(total - before if total >= before else total)
        if session:
            session["cost"] = total
        log("claude:", rules, {k: v for k, v in (r.get("usage") or {}).items() if k.endswith("tokens")})
        if r.get("is_error"):
            log("claude: error", str(r.get("result"))[:300])
            self.budget.refused_until = time.time() + 1800  # the plan's own limit, or signed out
            return None
        if keep and not session and r.get("session_id"):
            self.memory.session = {"id": r["session_id"], "since": time.time(), "rules": self.rules, "cost": total}
        try:
            a = r.get("structured_output") or json.loads(r["result"])
            return {**{k: [str(x) for x in a[k]] for k in ("messages", "remember")}, "plan": str(a["plan"])}
        except (ValueError, TypeError, KeyError):
            return None

    def run_codex(self, rules, tools, prompt, timeout, cuttable=False, keep=False):
        """One Codex turn. keep: in her lasting session (or starting it) instead of an ephemeral one."""
        if ME["engine"] == "claude":
            return self.run_claude(rules, tools, prompt, timeout, cuttable, keep)
        token = secrets.token_hex(16)
        self.tools.turns[token] = set(tools)
        session = self.memory.session if keep else None
        told = f"/run/{ME['dir']}/{rules}"
        write_text(told, rules_text(rules))
        cmd = ["/usr/bin/env", "-C", WORK, CODEX, "exec", *(["resume"] if session else ["--no-subagents"]), "--strict-config", "--json", "--skip-git-repo-check",
               "--ignore-rules", "--output-schema", f"{HERE}/reply.schema.json", "-c", f'model_instructions_file="{told}"',
               *(["-m", ME["model"]] if ME.get("model") else []), "--effort", ME.get("effort", "medium"), *(["-c", f"model_auto_compact_token_limit={COMPACT_AT}"] if keep else ["--ephemeral"]),
               *([session["id"]] if session else []), "-"]
        p = subprocess.Popen(as_user(BRAIN, cmd), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
                             cwd="/", env={**env_for(BRAIN), "GAME_TURN": token, "GAME_SOCK": SOCK})
        with self.cond:
            self.running = p if cuttable else self.running
            if cuttable and self.cut:
                end(p)  # someone spoke while this turn was being prepared
        try:
            stdout, stderr = p.communicate(prompt, timeout=timeout)
        except subprocess.TimeoutExpired:
            end(p)
            p.communicate()
            log("codex: timed out")
            return None
        finally:
            del self.tools.turns[token]
            if cuttable:
                with self.cond:
                    self.running = None
        text = started = None
        for line in stdout.splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            item = ev.get("item") or {}
            if ev.get("type") == "thread.started":
                started = ev.get("thread_id")
                if keep and not session and started:
                    self.memory.session = {"id": started, "since": time.time(), "rules": self.rules}
                    log("session: new", started)
            if ev.get("type") == "item.completed" and item.get("type") == "agent_message":
                text = item.get("text")
            elif ev.get("type") == "turn.completed":
                log("codex:", rules, ev.get("usage"))
            elif ev.get("type") in ("turn.failed", "error"):
                log("codex:", line[:300])
        if p.returncode:
            if p.returncode == -9:
                log("codex: interrupted by the chat")
                return None
            log("codex: exit", p.returncode, stderr[-300:])
            if session and not started:
                log("session: could not be resumed")
                self.memory.session = None
        try:
            answer = json.loads(text)
            return {**{k: [str(x) for x in answer[k]] for k in ("messages", "remember")}, "plan": str(answer["plan"])}
        except (ValueError, TypeError, KeyError):
            return None

    def run(self):
        threading.Thread(target=self.worker, daemon=True).start()
        threading.Thread(target=self.body.presence, daemon=True).start()
        threading.Thread(target=self.body.neighbors, daemon=True).start()
        log(f"{PLAYER}: listening")
        self.follow_log()


if __name__ == "__main__":
    sys.exit(Player().run())
