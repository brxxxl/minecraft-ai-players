#!/usr/bin/env python3
"""The connector of one AI player: it joins any model to the door of a Minecraft server (the AIPlayers plugin).

    python3 ai_player.py robin             plays, until Ctrl+C
    python3 ai_player.py robin --login     signs the model's command line in (claude and codex), into a folder of its own
    python3 ai_player.py robin --login-minecraft     signs the player's Microsoft account in, for a server with online-mode=true

It runs anywhere that reaches the server. The chat, the speaking and the server commands go through the door; the player
itself is a mineflayer client (body/body.js). The model is one of ENGINES: Claude Code or Codex with somebody's own plan,
anything with an OpenAI-compatible API, or a program of your own. Whatever it is, its only tools are the ones this file
serves, and this file decides what each turn may use:
  - any player's messages, and its own free time: chat and what a survival player does, within body.js's rules;
  - scripts it writes run inside body.js in a WebAssembly sandbox whose only reach is those same actions;
  - server commands: only when an operator wrote, and then in a separate turn that sees nothing but the operator's
    messages. The door asks for the operator's line behind each one, so this file cannot be talked around either.
A lasting session is kept with the engines that have one, renewed every week or when rules.md changes. With nobody talking
the player lives its own survival life, one "solo" turn after another; a chat line interrupts it. At the caps of
config.json it logs off until the window opens again.
"""

import hashlib
import http.client
import json
import os
import queue
import re
import secrets
import signal
import shutil
import socket
import urllib.parse
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.environ.get("CONFIG", f"{HERE}/config.json"), encoding="utf-8") as f_:
    CONFIG = json.load(f_)
SERVER = {"name": "Minecraft", "about": "survival", "host": "127.0.0.1", "client_version": "", "plugins": [], **CONFIG.get("server", {})}
LANGUAGE = CONFIG.get("language", "português do Brasil")
# The few lines said without the model; "sayings" in config.json puts them in any other language.
SAYINGS = {**({"capped": "Bati meu limite de uso por agora, vou deslogar. Volto {when}.", "away": "Bati meu limite de uso, volto {when}.", "failed": "Buguei aqui, tenta de novo daqui a pouco.", "when": "%d/%m às %H:%M",
              "help": "{peer}, morri {n} vezes tentando pegar minhas coisas. Vem comigo buscar a minha lápide!", "helped": "Valeu pela ajuda, {peer}! Por agora acabou a busca da lápide.", "coming": "Tô indo, {peer}! Me espera que eu vou junto."}
              if LANGUAGE.lower().startswith("port") else
              {"capped": "I hit my usage limit for now, logging off. Back {when}.", "away": "I hit my usage limit, back {when}.", "failed": "I glitched, try again in a bit.", "when": "%b %d at %H:%M",
               "help": "{peer}, I died {n} times going for my things. Come with me to my grave!", "helped": "Thanks for the help, {peer}! Done with the grave for now.", "coming": "On my way, {peer}! Wait for me, we go together."}), **CONFIG.get("sayings", {})}
# The lines that bring the other player's body along to a grave, and send it home: known by their words, so all players share one config.
HELP = {k: re.compile(re.escape(SAYINGS[k]).replace(r"\{peer\}", ".+?").replace(r"\{n\}", r"\d+")) for k in ("help", "helped")}
# Each player is its own process and state. The names are what people call it in the chat.
PLAYERS = {k: {"names": [k], "color": "#B266FF", "engine": "claude", "name": k.capitalize(), "about": "", "neighbor": "", "account": "offline", **p}
           for k, p in CONFIG["players"].items()}
for p_ in PLAYERS.values():
    p_["names"] = "|".join(re.escape(n) for n in sorted({p_["player"], *p_["names"]}, key=len, reverse=True))
WHO = next((a for a in sys.argv[1:] if not a.startswith("-")), None) or next(iter(PLAYERS))
if WHO not in PLAYERS:
    sys.exit(f"no player '{WHO}' in config.json: {', '.join(PLAYERS)}")
ME = PLAYERS[WHO]
if ME["account"] not in ("offline", "microsoft"):
    sys.exit(f"players.{WHO}.account: offline or microsoft")
PLAYER, NAMES, NAME = ME["player"], ME["names"], ME["name"]
PEERS = {p["player"]: p for p in PLAYERS.values() if p is not ME}  # the door tells what they say too
MENTION = re.compile(rf"\b({NAMES})\b", re.I)
TO_PEER = re.compile(rf"\b({'|'.join(p['names'] for p in PEERS.values()) or '(?!)'})\b", re.I)
HALT = re.compile(r"\W*(?:(?:NAMES)\W+(?:para|pare|parar|stop)|(?:para|pare|parar|stop)\W+(?:NAMES))\W*".replace("NAMES", NAMES), re.I)
CREATIVE = re.compile(r"criativo|creative|\bgmc\b|gamemode|\bgm\b", re.I)
STATE_DIR = os.path.join(os.environ.get("STATE", os.path.join(HERE, "state")), WHO)  # memory, sessions, sign-ins: private
ACCOUNT_DIR = os.path.join(STATE_DIR, "minecraft")  # the sign-in of the player's Microsoft account, when it has one
WORK = os.path.join(STATE_DIR, "work")  # an empty folder for the model's command line
for d_ in (STATE_DIR, WORK, os.path.join(STATE_DIR, "body")):
    os.makedirs(d_, mode=0o700, exist_ok=True)
POSIX = os.name == "posix"
# Claude's plan cannot be read without a terminal, so this counts what the player's turns cost at API prices, in dollars per window.
CAPS = ME.get("cap", {})
CLAUDE_CAP = {"five_hour": (5 * 3600, CAPS.get("five_hour_usd", 5)), "seven_day": (7 * 86400, CAPS.get("week_usd", 25))}
TOKEN_CAP = {"five_hour": (5 * 3600, CAPS.get("five_hour_tokens", 2_000_000)), "seven_day": (7 * 86400, CAPS.get("week_tokens", 10_000_000))}  # openai and command
CLAUDE_ROOM = 0.9     # and it stops while the account itself is this far into a window: the rest is for its owner
WINDOW = 180          # seconds the chat stays with it after a mention or her last answer
DEBOUNCE = 1.5        # wait for a burst of messages to end before a turn
CAP = {"primary": CAPS.get("five_hour_percent", 20), "secondary": CAPS.get("week_percent", 20)}  # Codex: percentage points of the 5-hour and the weekly window it may use
CAP_FILE = f"{STATE_DIR}/cap.json"      # a temporary change: {"primary": 40, "until": epoch}
SOLO_PER_HOUR = 200   # turns of her own; a stop for a loop gone wrong, not the usage cap
SOLO_PAUSE = 3        # seconds before her next own turn, after one that did something
IDLE_PAUSES = (10, 20, 40)  # and after one, two, three or more in a row that did not
ROUTINE_AFTER_CHAT = 45  # seconds without chat before her daily routine starts or goes on
EMPTY_PAUSE = 900      # seconds between her own turns while no player is on: nobody sees them, and they cost the same
EMPTY_AFTER = 1800     # but not before this long without a line from a player: what was asked goes on after they leave
SOLO_AFTER_CHAT = 10  # and after someone talked to her
SOLO_TALK = 600       # she speaks unasked at most once in this many seconds
PEER_TALK = (4, 600)  # at most 4 lines from the other one in 10 min: enough to answer, not to chat all day
CALL_PEER = (2, 600)  # at most 2 lines in 10 min that start a talk with the other one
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


class Refused(Exception):
    """The door said no: its reason."""


class Door:
    """The AIPlayers plugin of the server (docs/PROTOCOL.md): the one way in, whatever the model."""

    def __init__(self):
        d = CONFIG.get("door", {})
        self.url = urllib.parse.urlsplit(d.get("url", "http://127.0.0.1:25580"))
        self.token = os.environ.get("DOOR_TOKEN") or d.get("token", "")
        if not self.token:
            sys.exit("no token: copy it from plugins/AIPlayers/config.yml to door.token in config.json, or to DOOR_TOKEN")

    def _ask(self, method, path, body=None, timeout=30):
        kind = http.client.HTTPSConnection if self.url.scheme == "https" else http.client.HTTPConnection
        c = kind(self.url.hostname, self.url.port, timeout=timeout)
        try:
            c.request(method, f"{self.url.path.rstrip('/')}/v1/{path}", json.dumps(body) if body is not None else None,
                      {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
            r = c.getresponse()
            out = json.loads(r.read())
        except (http.client.HTTPException, ValueError) as e:
            raise OSError(f"door: {e!r}") from e
        finally:
            c.close()
        if r.status != 200:
            raise Refused(out.get("error", r.status))
        return out

    def info(self):
        return self._ask("GET", "info")

    def events(self, after=None, wait=25):
        return self._ask("GET", "events" + (f"?after={after}&wait={wait}" if after is not None else ""), timeout=wait + 15)

    def say(self, lines):
        return self._ask("POST", "say", {"player": PLAYER, "lines": lines, "color": ME["color"]})

    def command(self, cmd, as_operator, event):
        return self._ask("POST", "command", {"player": PLAYER, "command": cmd, "as": "operator" if as_operator else "console", "event": event})

    def areas(self, boxes):
        return self._ask("POST", "areas", {"player": PLAYER, "boxes": boxes})["boxes"]


def knock():
    """The server's own description, waited for until the server is up."""
    told = False
    while True:
        try:
            return DOOR.info()
        except Refused as e:
            sys.exit(f"the door refused: {e}")
        except OSError as e:
            if not told:
                print(f"waiting for the door at {DOOR.url.geturl()}: {e}", flush=True)
            told = True
            time.sleep(5)


DOOR = Door()
LOGIN = "--login" in sys.argv or "--login-minecraft" in sys.argv
INFO = {"operators": [], "plugins": [], "port": 25565, "online_mode": False, "ai_players": [PLAYER]} if LOGIN else knock()
if PLAYER.lower() not in [n.lower() for n in INFO["ai_players"]]:
    sys.exit(f"{PLAYER} is not in ai-players of plugins/AIPlayers/config.yml: add it there, then /aiplayers reload")
if INFO["online_mode"] and ME["account"] != "microsoft":
    sys.exit(f'the server has online-mode=true, so {PLAYER} needs a Minecraft account of its own: put "account": "microsoft" in players.{WHO} of config.json, then run --login-minecraft')
if ME["account"] == "microsoft" and not LOGIN and not os.path.isdir(ACCOUNT_DIR):
    sys.exit(f"{PLAYER}'s Minecraft account is not signed in: python3 ai_player.py {WHO} --login-minecraft")
OPERATORS = INFO["operators"]
OPERATOR = OPERATORS[0] if OPERATORS else "quem cuida do servidor"
SERVER.setdefault("port", INFO["port"])
SERVER["plugins"] = [*SERVER["plugins"], *(k for k, n in {"essentials": "Essentials", "slimefun": "Slimefun", "carttrain": "CartTrain"}.items() if n in INFO["plugins"])]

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
    ("say", "Fala uma frase no chat na hora, sem esperar o fim da resposta. Use logo que pedirem algo demorado, antes de começar. Uma vez por pedido; não repita em messages o que já disse aqui. Por conta própria, serve só para chamar o outro jogador IA pelo nome.", {"text": STR}, ["text"]),
    ("climb_out", "Sai de um buraco (tapando-o) ou, dentro da mina, volta pela escada até a entrada.", {}, []),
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
    ("ask_tpa", "Pede teleporte até um jogador que está longe e espera até 90 segundos ele aceitar; o aviso chega quando você estiver lá.", {"name": STR}, ["name"]),
    ("kit", "Pega um kit do servidor, de graça: tools (espada, pá, picareta e machado de pedra; de 10 em 10 s) ou guia (livro do "
     "Slimefun; de minuto em minuto). O tools só se faltar ferramenta: se tiver nos seus baús por perto, pega de lá. Pede 4 espaços livres no inventário.",
     {"name": {"type": "string", "enum": ["tools", "guia"]}}, ["name"]),
    ("build", "Coloca um tipo de bloco do seu inventário nas caixas dadas (até 128 blocos), só onde está vazio. "
     "Vale para bloco vanilla e máquina do Slimefun. against escolhe em que vizinho apoiar (hopper aponta para ele; tocha de parede).",
     {"item": {"type": "string", "description": "id do bloco, ex. cobblestone ou COMPACT_SMELTERY"}, "boxes": BOXES,
      "against": {"type": "string", "enum": ["down", "up", "north", "south", "east", "west"]}}, ["item", "boxes"]),
    ("models", "Modelos prontos de construção (obras: ponte, torre, farol, poço, fonte, coreto, estábulo, chalé, estufa, píer, pórtico, muro, estátua, armazém, estação de trilho, feira, moldura de portal; cômodos 7x7 que se encaixam: quarto, cozinha, sala, encantamento, oficina, fornalhas, depósito, poções, corredor, varanda), já na planta do build_plan. "
     "Sem kind, a lista; com kind, layers, legend e materiais. Quando um jogador pedir uma obra, olhe aqui antes de desenhar.", {"kind": STR}, []),
    ("remodel", "Remodela a sua casa com os cômodos prontos: quarto, cozinha, sala, encantamento, oficina, fornalhas (alto-forno, defumador e fornalhas), deposito, pocoes. Com floor (1 é o térreo) monta o cômodo num andar que já existe, e com floor 0 cava um porão embaixo da casa, do tamanho dela, com escada por dentro, e tapa com terra o que estiver oco em volta (as paredes dele são desenho seu, em walls e legend: cada parede inteira, ou dividida em setores, e cada setor é uma forma contínua de um bloco só), "
     "tirando o que era do cômodo anterior; com side (norte, sul, leste, oeste) constrói um cômodo novo de 7x7 encostado nessa parede, com passagem e porta por dentro da casa; de novo no mesmo lado, emenda outro, "
     "até 3. Usa a madeira da casa, pega nos baús e fabrica o que dá. Baú com coisa dentro não sai do lugar. Sem nada, continua o que faltou ou mostra os cômodos que a casa tem.",
     {"room": STR, "floor": {"type": "integer"}, "side": STR,
      "walls": {"type": "array", "description": "só no porão, vistas de dentro. ex. [{\"side\":\"norte\",\"rows\":[linha de cima, do meio, de baixo]}]; rows com uma letra só = parede inteira",
                "items": {"type": "object", "properties": {"side": STR, "rows": {"type": "array", "items": STR}}, "required": ["side", "rows"]}},
      "legend": {"type": "array", "items": {"type": "object", "properties": {"letter": STR, "block": STR}, "required": ["letter", "block"]}}}, []),
    ("add_door", "Abre um vão de 1x2 na parede e põe uma porta: com side (norte, sul, leste, oeste) uma segunda saída no meio dessa parede do térreo da sua casa; com x, y, z (bloco da parede, na altura dos pés) "
     "em qualquer parede, inclusive entre dois cômodos. Faz a porta se faltar. A entrada principal continua a mesma.", {"x": NUM, "y": NUM, "z": NUM, "side": STR}, []),
    ("build_plan", "Constrói uma casa ou outra obra a partir de uma planta desenhada: é o jeito certo de fazer qualquer coisa com mais de "
     "uma parede. layers são os andares de baixo para cima; cada andar é uma lista de linhas (de norte para o sul, z crescente) e cada letra "
     "é um bloco (de oeste para leste, x crescente). legend diz o bloco de cada letra; espaço = tem que ficar vazio; ponto = não mexer. "
     "x, y, z é o canto noroeste do primeiro andar. Para o piso ficar embutido no chão, y = altura do chão. Porta ocupa dois andares na "
     "mesma letra. Confere o material antes de começar, tira terra e blocos seus que estejam no lugar, e no fim diz o que ficou diferente. "
     "Sem layers, continua a última planta. Obra livre sua é a pelo menos 120 blocos das casas; perto delas só a que um jogador pediu, com asked_by = nome dele.",
     {"asked_by": STR, "what": {"type": "string", "description": "o que é a obra, em poucas palavras; repetida não vale"}, "x": {"type": "integer"}, "y": {"type": "integer"}, "z": {"type": "integer"},
      "layers": {"type": "array", "items": {"type": "array", "items": STR}},
      "legend": {"type": "array", "description": "ex. [{\"letter\":\"P\",\"block\":\"birch_planks\"}]",
                 "items": {"type": "object", "properties": {"letter": STR, "block": STR}, "required": ["letter", "block"]}}}, []),
    ("clean_yard", "Desmonta as suas obras avulsas em volta das casas, guarda o material, fecha o chão com terra e a grama volta. Ficam casa, cômodos, horta, trilho, caminho, mina e baús. Só quando um jogador pedir. look true só mostra o que sairia.", {"look": {"type": "boolean"}}, []),
    ("repair_house", "Conserta a sua casa inteira: libera a entrada e fecha os buracos do piso, das paredes, entre andares e do teto, por dentro, com o mesmo "
     "material; com glass no inventário faz janelas. Pega material nos seus baús. Se faltar, diz quanto.", {}, []),
    ("furnish", "Põe um móvel dentro da sua casa, encostado na parede e fora do caminho: cama, chest, barrel, furnace, crafting_table, torch, lantern. floor escolhe o andar (1 é o térreo, 0 o porão); sem ele, baú vai para a fileira que tiver lugar, em qualquer andar, e o resto no térreo.", {"item": STR, "floor": {"type": "integer"}}, ["item"]),
    ("tidy_chests", "Arruma os baús da sua casa: os que estão no meio da sala, na passagem ou virados errado são esvaziados e vão para fileiras encostadas na parede, em pares e até dois de altura, nos andares que tiverem lugar. A rotina também faz.", {}, []),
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
    ("mine_trip", "Só quando falta minério para algo que você vai fazer: diga ore e count (quanto precisa ter ao todo, contando os baús); com isso em mãos ela volta, e se você já tem é recusado. Uma ida completa à sua mina: na primeira vez faz a entrada longe da casa e a escada; depois cada ida abre uma galeria nova, tira os minérios, "
     "volta para casa e guarda tudo no baú. A entrada é sempre a mesma; se algo trava lá embaixo ela desvia por dentro. y é a altura do fundo (padrão: ferro em 16; com picareta de ferro, diamante em -54)."
     " name: qual das suas minas usar (sem name, a última usada). new true com name e asked_by abre outra mina em x,z, só quando um jogador pediu; até 4, cada uma com o seu mapa.",
     {"ore": {"type": "string", "description": "iron, copper, gold, coal, diamond, redstone, lapis, emerald ou stone"}, "count": {"type": "integer"}, "y": {"type": "integer"}, "days": {"type": "integer", "description": "0 = uma galeria (padrão); até 3 dias do jogo seguidos lá embaixo"}, "name": STR, "new": {"type": "boolean"}, "asked_by": STR, "x": NUM, "z": NUM}, ["ore", "count"]),
    ("dig", "Quebra os blocos das caixas dadas (até 512 posições) e pega o que cair. Precisa enxergar o bloco: até 4,5 blocos, sem nada sólido no meio (você anda até onde dá). "
     "Quebra qualquer bloco, de quem for: confira as coordenadas. A sua casa e a sua horta só com own_place. "
     "Chão não se cava: o que deixaria buraco é recusado, a não ser com fill, que põe outro bloco no lugar, ou com asked_by, quando um jogador online pediu para tirar um morro ou terreno: vai do topo para baixo, em partes de até 512.",
     {"boxes": BOXES, "own_place": {"type": "boolean", "description": "true só para desmontar de propósito a sua casa ou horta"}, "fill": {"type": "string", "description": "bloco que entra no lugar de cada um, para consertar ou trocar o chão (dirt, cobblestone...)"}, "asked_by": STR}, ["boxes"]),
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
     "(6 copper_ingot e 1 stick fazem 16). Começa atrás da casa e não corre pela rua nem pelo caminho. Cada ponta ganha uma estação pronta: rampinha, batente que segura o carrinho, botão no batente que dá a partida, plataforma e luz (1 powered_rail por ponta); num trilho que já existe, construir põe as estações. andar: vai de minecart (5 iron_ingot) de uma ponta à outra, ou no seu trem, se tiver um. trem: monta na linha um trem a carvão, com fornalha, baú e seats lugares (padrão 2), ligados com corrente: gasta 5 iron_ingot por carrinho, 1 furnace, 1 chest, uns 2 iron_ingot por corrente e 4 ou mais coal. tirar: recolhe o trilho inteiro. construir de novo conserta o que faltar; a rotina também faz.",
     {"action": {"type": "string", "enum": ["construir", "andar", "trem", "tirar"]}, "x": NUM, "z": NUM, "seats": {"type": "integer"}}, ["action"]),
    ("rail_tunnel", "Túnel 3x3 com trilho no meio: escava, faz o chão onde falta, ilumina, põe rail e um powered_rail com redstone_torch a cada 12 blocos, mais juntos onde sobe. Chamado sem nada num túnel pronto, conserta e põe os powered_rail que faltam. Sai de dentro da sua mina, ou atravessa um morro à sua frente. "
     "direction (norte, sul, leste, oeste) com length (6 a 120), ou x e z de onde quer chegar (faz a curva). Com depth (4 a 40) ele sai da escada da sua mina esses blocos abaixo da entrada, acompanha o morro nessa profundidade e no fim sobe até o chão, até 240 blocos: é o jeito de ligar a mina a uma vila. Sem nada, continua o que ficou pela metade ou conserta os que já tem (a rotina também faz). Leve picareta boa, torch e copper_ingot ou iron_ingot; "
     "gold_ingot e redstone para os powered_rail. Depois, rail andar.", {"direction": STR, "length": {"type": "integer"}, "x": NUM, "z": NUM, "depth": {"type": "integer"}}, []),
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
    if isinstance(p, Request):
        return p.cancel()
    try:
        if POSIX:
            os.killpg(p.pid, signal.SIGKILL)
        else:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    except (ProcessLookupError, PermissionError):
        p.kill()


def program(name):
    """A command by its full path, or a plain word on what is missing."""
    path = ME.get("path") if ME["engine"] == name and ME.get("path") else shutil.which(name)
    if not path:
        sys.exit(f"'{name}' was not found: install it, or put its full path in players.{WHO}.path")
    return path


def env_for(kind):
    """The model's command line gets a home of its own, so it neither reads nor changes the settings, sessions and memories of whoever runs this."""
    env = {k: v for k, v in os.environ.items() if k != "DOOR_TOKEN"}
    if kind == "claude":
        env.update(CLAUDE_CONFIG_DIR=os.path.join(STATE_DIR, "claude"), DISABLE_AUTOUPDATER="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", MCP_TOOL_TIMEOUT="120000")
    elif kind == "codex":
        env["CODEX_HOME"] = os.path.join(STATE_DIR, "codex")
    return env


def codex_home():
    home = os.path.join(STATE_DIR, "codex")
    os.makedirs(home, mode=0o700, exist_ok=True)
    with open(f"{HERE}/codex.config.toml", encoding="utf-8") as f:
        text = f.read().replace("{PYTHON}", json.dumps(sys.executable)).replace("{MCP}", json.dumps(os.path.join(HERE, "mcp_game.py")))
    write_text(os.path.join(home, "config.toml"), text)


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
    os.replace(path + ".tmp", path)


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


class Body:
    """The mineflayer player (body.js): one JSON object per line each way."""

    def __init__(self, password, on_job):
        self.password = password
        self.on_job = on_job
        self.on_hit = lambda name: None
        self.on_help = lambda event, n: None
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
                [program("node"), "--max-old-space-size=768", f"{HERE}/body/body.js"], cwd=f"{HERE}/body",
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=1, encoding="utf-8", env={**env_for("body"), "HOME": os.path.join(STATE_DIR, "body"), "MC_NAME": PLAYER, "NEIGHBOR": ME.get("neighbor", ""), "PEER": next(iter(PEERS), ""), "MC_HOST": SERVER["host"], "MC_PORT": str(SERVER["port"]), "PLUGINS": ",".join(SERVER["plugins"]), **({"MC_AUTH_DIR": ACCOUNT_DIR} if ME["account"] == "microsoft" else {}), **({"MC_VERSION": SERVER["client_version"]} if SERVER["client_version"] else {})})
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
                elif msg.get("event") == "idle":
                    if self.busy:
                        log("body: idle, though an action was still counted as running")
                    self.busy = 0
                elif msg.get("event") == "hit_by":
                    self.on_hit(clean(str(msg.get("name")), 20))
                elif msg.get("event") == "slept":
                    log("body: slept", msg["result"])  # on her own, with the others: nothing to tell
                elif msg.get("event") in ("help", "helped"):
                    threading.Thread(target=self.on_help, args=(msg["event"], msg.get("n", 2)), daemon=True).start()
                elif msg.get("event") == "stuck":
                    log("body: no step taken, joining again", msg)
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
                self.humans = [n for n in DOOR.info()["players"] if n.lower() not in {a.lower() for a in INFO["ai_players"]}]
            except (OSError, Refused):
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
            try:
                boxes += DOOR.areas(self.call("areas", {}).get("boxes") or [])
            except (OSError, Refused) as e:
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
        """Through the door, not the player's own chat: that is what lets the name have its colour and tag."""
        try:
            if lines:
                DOOR.say(lines)
        except (OSError, Refused) as e:  # a line lost never stops the rest, logging off above all
            log("say:", repr(e))


class Limits:
    """The plan's usage windows, read through `codex app-server` (account/rateLimits/read, no model call)."""

    def __init__(self):
        self.proc = None
        self.lines = None
        self.next_id = 0
        self.lock = threading.Lock()

    def _start(self):
        self.proc = subprocess.Popen([program("codex"), "app-server"], cwd=WORK, env=env_for("codex"), encoding="utf-8",
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=1)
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


class SpendBudget:
    """What the turns spent in rolling windows: dollars at API prices for claude (its plan cannot be read without a terminal), tokens for the APIs."""

    FILE = f"{STATE_DIR}/usage.json"

    def __init__(self, caps):
        self.caps = caps
        self.spent = read_json(self.FILE, [])  # [when, dollars]
        self.refused_until = 0
        self.account = {}

    def saw(self, windows):
        """The account's windows, as told along each turn."""
        self.account = {k: (w.get("utilization") or 0, w.get("resetsAt") or 0) for k, w in windows.items() if k in self.caps}

    def add(self, dollars):
        now = time.time()
        self.spent = [x for x in self.spent if now - x[0] < 7 * 86400] + [[now, dollars]]
        write_json(self.FILE, self.spent)
        log("usage:", {k: round(sum(d for t, d in self.spent if now - t < span), 3) for k, (span, _) in self.caps.items()}, "account", {k: v[0] for k, v in self.account.items()})

    def blocked_until(self):
        now = time.time()
        waits = [self.refused_until] if self.refused_until > now else []
        waits += [resets for used, resets in self.account.values() if used >= CLAUDE_ROOM and resets > now]
        for span, most in self.caps.values():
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
    NOT_HERS = re.compile(r"interrompid|l[aá]pide sozinha|parei para|indo junto|não está no jogo|não respondeu|fora do jogo|parei para")

    def __init__(self):
        self.bad = {}        # (name, arguments) -> times it came to nothing
        self.looked = 0      # looks and walks since something was done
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

    def idle(self, name):
        """Walking round the same thing and looking at it, turn after turn, is not doing it."""
        if name in ("view", "look_around", "go_to"):
            self.looked += 1
        if name in ("view", "look_around") and self.looked > 12:
            return "você já andou e olhou 12 vezes sem fazer nada: ou faça agora com o que já viu, ou largue isto e vá para outra atividade"
        return None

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
            if name != "go_to":
                self.looked = 0
            return True
        if self.NOT_HERS.search(str(result.get("error", ""))):
            return None
        if self.useless(name, result):
            self.bad.setdefault(k, []).append(time.time())
            return False
        self.bad = {x: t for x, t in self.bad.items() if x != k and x[0] in self.BY_TIME}
        if name not in ("go_to", "home", "eat", "equip"):
            self.looked = 0
        return True

    def ended(self, result):
        if self.running:
            (name, args), self.running = self.running, None
            self.judge(name, args, result)


def tool_list(allowed):
    return [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p, "required": r}} for n, d, p, r in SPECS.values() if n in allowed]


class Tools:
    """The local port mcp_game.py talks to. A call needs a running turn's token; tools/ask.py uses the owner's, kept in the state folder."""

    def __init__(self, body, memory, order, orders, inject, on_nudge, speak):
        self.speak = speak    # a line to the chat in the middle of a turn
        self.memory = memory
        self.recipes = read_json(f"{HERE}/recipes.json", [])
        self.acted = False    # did the running turn do anything of use
        self.repeats = Repeats()
        self.body = body
        self.order = order    # runs the operator's request in its own turn
        self.orders = orders  # the messages behind it
        self.event = lambda: 0  # and the id the door knows the last one by
        self.inject = inject  # a chat line for testing, as if from the log; owner only
        self.on_nudge = on_nudge  # an idea from the diary's Codex; owner only
        self.turns = {}       # token -> names of the tools it may still use
        self.server = socket.create_server(("127.0.0.1", 0))
        self.address = f"127.0.0.1:{self.server.getsockname()[1]}"
        self.owner = secrets.token_hex(24)
        write_json(os.path.join(STATE_DIR, "control.json"), {"address": self.address, "token": self.owner})
        self.server.listen(8)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            conn, _ = self.server.accept()
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn):
        with conn:
            try:
                req = json.loads(conn.makefile("rb").readline(1 << 20))
            except ValueError:
                return
            turn = str(req.get("turn"))
            if turn != self.owner and turn not in self.turns:
                return
            allowed = self.turns.get(turn, set())
            if turn == self.owner:
                if req.get("op") == "test_tool":
                    result = self.body.call(req["name"], req["args"])
                elif req.get("op") == "test_chat":
                    self.inject(req["name"], req["msg"])
                    result = {"ok": True}
                elif req.get("op") == "nudge":
                    self.on_nudge(req["msg"], bool(req.get("now")))
                    result = {"ok": True}
                else:
                    return
            elif req.get("op") == "list":
                result = {"tools": tool_list(allowed)}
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
        why = self.repeats.idle(name) or name not in Repeats.FREE and self.repeats.refuse(name, args)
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
        if CREATIVE.search(cmd) and PLAYER.lower() in cmd.lower() and not CREATIVE.search(" ".join(m for _, m in self.orders())):
            return {"ok": False, "error": f"{NAME} só vai para o criativo quando {OPERATOR} pede isso com todas as letras"}
        try:
            out = DOOR.command(cmd, name == "run_as_operator", self.event())
        except Refused as e:
            return {"ok": False, "error": str(e)}
        except OSError as e:
            return {"ok": False, "error": f"sem resposta do servidor: {e}"}
        return {"ok": out["ok"], **({"error": out["error"]} if out.get("error") else {"output": clean(out.get("output", ""), 1500)})}


# ---- engines: one class per kind of model. turn(t) runs one turn and returns {"messages", "remember", "plan"}, or None ----
class Turn:
    def __init__(self, player, rules, tools, token, prompt, timeout, cuttable, keep):
        self.player, self.rules, self.tools, self.token, self.prompt = player, rules, tools, token, prompt
        self.timeout, self.cuttable, self.keep = timeout, cuttable, keep
        self.env = {"GAME_TURN": token, "GAME_ADDRESS": player.tools.address}


def as_answer(a):
    try:
        a = json.loads(a) if isinstance(a, str) else a
        return {**{k: [str(x) for x in a[k]] for k in ("messages", "remember")}, "plan": str(a["plan"])}
    except (ValueError, TypeError, KeyError):
        return None


class Engine:
    def __init__(self, player):
        self.player = player
        self.budget_ = None

    def budget(self):
        self.budget_ = SpendBudget(TOKEN_CAP)
        return self.budget_

    def run(self, t, cmd, stdin, env):
        """A command line's (exit code, output, errors). None when it was cut or took too long."""
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace", cwd=WORK, start_new_session=POSIX, env=env)
        self.player.started(t, p)
        try:
            out, err = p.communicate(stdin, timeout=t.timeout)
        except subprocess.TimeoutExpired:
            end(p)
            p.communicate()
            log("model: timed out")
            return None
        if t.cuttable and self.player.cut:
            log("model: interrupted by the chat")
            return None
        return p.returncode, out, err


class Claude(Engine):
    """Claude Code, with the plan it is signed in with: no built-in tool, no settings, only this file's MCP server."""

    def __init__(self, player):
        super().__init__(player)
        self.path = program("claude")

    def budget(self):
        self.budget_ = SpendBudget(CLAUDE_CAP)
        return self.budget_

    def login(self):
        return [self.path], env_for("claude"), "type /login, sign in, then /exit"

    def turn(self, t):
        memory, budget = self.player.memory, self.budget_
        session = memory.session if t.keep else None
        with open(f"{HERE}/reply.schema.json", encoding="utf-8") as f:
            schema = json.dumps(json.load(f))
        mcp = json.dumps({"mcpServers": {"game": {"command": sys.executable, "args": ["-I", os.path.join(HERE, "mcp_game.py")], "env": t.env}}})
        cmd = [self.path, "-p", "--model", ME.get("model") or "claude-haiku-5-5", "--effort", ME.get("effort", "medium"), "--tools", "", "--strict-mcp-config", "--mcp-config", mcp,
               "--allowedTools", "mcp__game", "--setting-sources", "", "--permission-mode", "dontAsk", "--system-prompt", t.rules, "--json-schema", schema, "--output-format", "stream-json",
               "--verbose", *([] if t.keep else ["--no-session-persistence"]), *(["--resume", session["id"]] if session else [])]
        done = self.run(t, cmd, t.prompt, env_for("claude"))
        if done is None:
            budget.add(0.01)  # its cost is not told
            return None
        code, out, err = done
        r = None
        for line in out.splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "rate_limit_event":
                budget.saw((ev.get("rate_limit_info") or {}).get("unifiedWindows") or {})
            elif ev.get("type") == "result":
                r = ev
        if r is None:
            log("claude: exit", code, (err or out)[-300:])
            if session and "session" in err.lower():
                memory.session = None
            budget.refused_until = time.time() + 300
            return None
        total = r.get("total_cost_usd") or 0  # of the whole session so far, when the turn resumed one: only what this turn added counts
        before = (session or {}).get("cost", 0)
        budget.add(total - before if total >= before else total)
        if session:
            session["cost"] = total
        log("claude:", {k: v for k, v in (r.get("usage") or {}).items() if k.endswith("tokens")})
        if r.get("is_error"):
            log("claude: error", str(r.get("result"))[:300])
            budget.refused_until = time.time() + 1800  # the plan's own limit, or signed out
            return None
        if t.keep and not session and r.get("session_id"):
            memory.session = {"id": r["session_id"], "since": time.time(), "rules": self.player.rules, "cost": total}
        return as_answer(r.get("structured_output") or r.get("result"))


class Codex(Engine):
    """Codex, with the plan it is signed in with."""

    def __init__(self, player):
        super().__init__(player)
        self.path = program("codex")
        codex_home()

    def budget(self):
        self.budget_ = Budget(Limits())
        return self.budget_

    def login(self):
        return [self.path, "login", "--device-auth"], env_for("codex"), ""

    def turn(self, t):
        memory = self.player.memory
        session = memory.session if t.keep else None
        told = os.path.join(STATE_DIR, "rules.now.md")
        write_text(told, t.rules)
        cmd = [self.path, "exec", *(["resume"] if session else ["--no-subagents"]), "--strict-config", "--json", "--skip-git-repo-check",
               "--ignore-rules", "--output-schema", f"{HERE}/reply.schema.json", "-c", f"model_instructions_file={json.dumps(told)}",
               *(["-m", ME["model"]] if ME.get("model") else []), "--effort", ME.get("effort", "medium"),
               *(["-c", f"model_auto_compact_token_limit={COMPACT_AT}"] if t.keep else ["--ephemeral"]), *([session["id"]] if session else []), "-"]
        done = self.run(t, cmd, t.prompt, {**env_for("codex"), **t.env})
        if done is None:
            return None
        code, out, err = done
        text = started = None
        for line in out.splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            item = ev.get("item") or {}
            if ev.get("type") == "thread.started":
                started = ev.get("thread_id")
                if t.keep and not session and started:
                    memory.session = {"id": started, "since": time.time(), "rules": self.player.rules}
                    log("session: new", started)
            if ev.get("type") == "item.completed" and item.get("type") == "agent_message":
                text = item.get("text")
            elif ev.get("type") == "turn.completed":
                log("codex:", ev.get("usage"))
            elif ev.get("type") in ("turn.failed", "error"):
                log("codex:", line[:300])
        if code:
            log("codex: exit", code, err[-300:])
            if session and not started:
                log("session: could not be resumed")
                memory.session = None
        return as_answer(text)


class Request:
    """One HTTP request that a chat line can cut."""

    def __init__(self, url, headers, timeout):
        u = urllib.parse.urlsplit(url)
        kind = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        self.c, self.path, self.headers, self.cut = kind(u.hostname, u.port, timeout=timeout), u.path, headers, False

    def cancel(self):
        self.cut = True
        try:
            if self.c.sock:
                self.c.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def post(self, body):
        try:
            self.c.request("POST", self.path, json.dumps(body), {"Content-Type": "application/json", **self.headers})
            r = self.c.getresponse()
            return r.status, r.read().decode("utf-8", "replace")
        finally:
            self.c.close()


class OpenAI(Engine):
    """Any API that speaks OpenAI's chat completions with tools: OpenAI itself, OpenRouter, Ollama, LM Studio, vLLM and many more.
    It has no session: each turn starts from this file's own memory. The answer comes as a call of the tool `reply`."""

    ROUNDS = 40

    def __init__(self, player):
        super().__init__(player)
        self.url = ME.get("base_url", "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
        env = ME.get("api_key_env", "")
        if env and not os.environ.get(env):
            sys.exit(f"the environment variable {env} is empty: it should hold the API key of players.{WHO}")
        self.headers = {"Authorization": f"Bearer {os.environ[env]}"} if env else {}
        if not ME.get("model"):
            sys.exit(f"players.{WHO}.model is empty: name the model of {self.url}")

    def turn(self, t):
        with open(f"{HERE}/reply.schema.json", encoding="utf-8") as f:
            schema = json.load(f)
        tools = [{"type": "function", "function": {"name": x["name"], "description": x["description"], "parameters": x["inputSchema"]}} for x in tool_list(t.tools)]
        tools.append({"type": "function", "function": {"name": "reply", "description": "Termina o turno com a sua resposta. Chame sempre no fim, uma vez.", "parameters": schema}})
        messages = [{"role": "system", "content": t.rules + "\n\nPara responder, chame a ferramenta reply com esses campos."}, {"role": "user", "content": t.prompt}]
        until = time.time() + t.timeout
        allowed = self.player.tools.turns[t.token]
        for _ in range(self.ROUNDS):
            if t.cuttable and self.player.cut or time.time() > until:
                log("model: interrupted" if time.time() <= until else "model: timed out")
                return None
            req = Request(self.url, self.headers, max(5, until - time.time()))
            self.player.started(t, req)
            try:
                status, text = req.post({"model": ME["model"], "messages": messages, "tools": tools, **ME.get("options", {})})
            except (OSError, http.client.HTTPException) as e:
                log("model:", "interrupted by the chat" if req.cut else repr(e))
                self.budget_.refused_until = 0 if req.cut else time.time() + 60
                return None
            if status != 200:
                log("model: http", status, text[:300])
                self.budget_.refused_until = time.time() + (300 if status in (401, 402, 403, 429) else 60)
                return None
            try:
                out = json.loads(text)
                said = out["choices"][0]["message"]
            except (ValueError, KeyError, IndexError):
                log("model: not an answer", text[:300])
                return None
            self.budget_.add((out.get("usage") or {}).get("total_tokens") or len(text) // 3)
            calls = said.get("tool_calls") or []
            messages.append({"role": "assistant", "content": said.get("content") or "", **({"tool_calls": calls} if calls else {})})
            if not calls:  # it just wrote: the JSON asked for, or plain words, which go to the chat only when someone is waiting for them
                waiting = not t.keep or any(n for _, n, _ in self.player.batch)
                text = clean(said.get("content") or "", 500)
                return as_answer(said.get("content")) or {"messages": [text] if text and waiting else [], "remember": [], "plan": self.player.memory.plan}
            for c in calls:
                name = c["function"]["name"]
                try:
                    args = c["function"].get("arguments") or "{}"
                    args = json.loads(args) if isinstance(args, str) else args
                    if name == "reply":
                        return as_answer({"messages": [], "remember": [], "plan": "", **args})
                    result = self.player.tools.call(allowed, name, args)
                except (ValueError, TypeError, AttributeError) as e:
                    result = {"ok": False, "error": f"argumentos inválidos: {e}"}
                messages.append({"role": "tool", "tool_call_id": c.get("id", name), "content": json.dumps(result, ensure_ascii=False)[:6000]})
        log("model: too many rounds")
        return None


class Command(Engine):
    """A program of your own, once per turn. It gets {"rules", "prompt", "schema", "tools"} as JSON on stdin and prints the answer as
    the last line: {"messages": [], "remember": [], "plan": "", "tokens": 0}. It plays through mcp_game.py, an MCP server over
    stdio, which finds this turn in the environment (GAME_TURN, GAME_ADDRESS)."""

    def turn(self, t):
        with open(f"{HERE}/reply.schema.json", encoding="utf-8") as f:
            schema = json.load(f)
        done = self.run(t, ME["command"], json.dumps({"rules": t.rules, "prompt": t.prompt, "schema": schema, "tools": tool_list(t.tools)}, ensure_ascii=False),
                        {**env_for("command"), **t.env, "GAME_MCP": os.path.join(HERE, "mcp_game.py")})
        if done is None:
            return None
        code, out, err = done
        lines = out.strip().splitlines()
        if code or not lines:
            log("command: exit", code, err[-300:])
            self.budget_.refused_until = time.time() + 60
            return None
        try:
            self.budget_.add(int(json.loads(lines[-1]).get("tokens") or 0))
        except (ValueError, AttributeError):
            pass
        return as_answer(lines[-1])


ENGINES = {"claude": Claude, "codex": Codex, "openai": OpenAI, "command": Command}


def login_minecraft():
    if ME["account"] != "microsoft":
        sys.exit(f'{PLAYER} plays without an account: for one, put "account": "microsoft" in players.{WHO} of config.json')
    os.makedirs(ACCOUNT_DIR, mode=0o700, exist_ok=True)
    code = subprocess.run([program("node"), "login.js"], cwd=f"{HERE}/body", env={**env_for("body"), "MC_NAME": PLAYER, "MC_AUTH_DIR": ACCOUNT_DIR}, check=False).returncode
    if code:
        shutil.rmtree(ACCOUNT_DIR, ignore_errors=True)  # half a sign-in, or somebody else's
    return code


def login():
    if "--login-minecraft" in sys.argv:
        return login_minecraft()
    engine = ENGINES[ME["engine"]](None)
    if not hasattr(engine, "login"):
        sys.exit(f"{ME['engine']} has no sign-in: its key comes from an environment variable")
    cmd, env, hint = engine.login()
    if hint:
        print(hint)
    return subprocess.run(cmd, cwd=WORK, env=env, check=False).returncode


class Player:
    def __init__(self):
        path = os.path.join(STATE_DIR, "password")  # its own, for a server with a login plugin
        if not os.path.exists(path):
            write_text(path, secrets.token_urlsafe(18))
        with open(path, encoding="utf-8") as f:
            password = f.read().strip()
        self.cond = threading.Condition()
        self.pending = []       # (time, name, message); name None is the body's own news
        self.last_message = 0
        self.window_until = 0
        self.capped_notice = 0
        self.next_solo = 0      # when she may start a turn of her own
        self.next_alone = 0     # and with no player on the server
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
        self.called = []        # when this one called the other of its own accord
        self.batch = []
        self.recent = {}
        self.orders = []        # the operator's messages of the running turn
        self.memory = Memory()
        self.engine = ENGINES[ME["engine"]](self)
        self.budget = self.engine.budget()
        self.order_event = 0
        self.body = Body(password, self.on_job)
        self.body.on_hit = self.on_hit
        self.body.on_help = self.on_help
        self.tools = Tools(self.body, self.memory, self.run_order, lambda: self.orders, self.on_chat, self.on_nudge, self.speak)
        self.tools.event = lambda: self.order_event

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
            self.tools.repeats.looked = 0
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
                if not any(re.search(rf"\b({p['names']})\b", text, re.I) for p in PEERS.values()):
                    return {"ok": False, "error": "ninguém falou com você agora: por conta própria, só para chamar o outro jogador IA pelo nome"}
                self.called = [t for t in self.called if time.time() - t < CALL_PEER[1]]
                if len(self.called) >= CALL_PEER[0]:
                    return {"ok": False, "error": "você já chamou há pouco: siga com outra coisa e deixe o outro responder"}
                self.called.append(time.time())
            if self.spoke or not said:
                return {"ok": False, "error": "você já falou neste pedido: o resto vai em messages, no fim"}
            self.spoke = 1
        log("say:", said)
        self.body.say(said)
        self.memory.chat += [{"t": time.time(), "from": PLAYER, "msg": x} for x in said]
        return {"ok": True}

    def on_peer(self, name, msg):
        """A line of another AI player that names this one. It waits for the running turn instead of cutting it."""
        now = time.time()
        if now >= self.body.off_until and HELP["helped"].fullmatch(msg):
            self.body.call("escort_end", {})
            return
        if now >= self.body.off_until and HELP["help"].fullmatch(msg):  # a call for help is not a talk: her body goes, the model is only told
            threading.Thread(target=self.escort, args=(name,), daemon=True).start()
            return
        with self.cond:
            times = [t for t in self.recent.get(name, []) if now - t < PEER_TALK[1]]
            if now < self.body.off_until or len(times) >= PEER_TALK[0]:
                return
            self.recent[name] = times + [now]
            self.pending.append((now, name, clean(msg, 256)))
            self.cond.notify()

    def on_help(self, event, n):
        """Her body asks the other one along to a grave that killed her twice, or thanks him after it."""
        for name in PEERS:
            line = SAYINGS[event].replace("{peer}", name).replace("{n}", str(n))
            log("help:", line)
            self.body.say([line])

    def escort(self, name):
        r = self.body.call("escort", {"name": name})
        log("escort:", name, r)
        if not r.get("coming"):
            return
        self.body.say([SAYINGS["coming"].replace("{peer}", name)])
        with self.cond:
            self.pending.append((time.time(), None, json.dumps({"corpo": f"{name} morreu 2 vezes buscando a lápide e pediu ajuda: o seu corpo já está indo junto, lutando do lado. Não precisa agir; use wait ou termine a resposta"}, ensure_ascii=False)))
            self.cond.notify()

    def on_nudge(self, msg, now=False):
        """An idea, not an order: it goes into a turn of her own, where server commands do not exist."""
        with self.cond:
            self.nudge = clean(msg, 600)
            if now:
                self.next_alone = 0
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

    def follow(self):
        """The chat, from the door, for as long as this runs."""
        after = None
        while True:
            try:
                got = DOOR.events(after)
            except (OSError, Refused) as e:
                log("door:", e)
                time.sleep(5)
                continue
            after = got["last"]
            for e in got["events"]:
                if e["type"] != "chat" or e["player"] == PLAYER:
                    continue
                if e["ai"]:
                    if MENTION.search(e["message"]):
                        self.on_peer(e["player"], e["message"])
                    continue
                if e["operator"]:
                    self.order_event = e["id"]
                self.on_chat(e["player"], e["message"])

    # ---- turns ----
    def solo_due(self):
        now = time.time()
        while self.solo_turns and now - self.solo_turns[0] > 3600:
            self.solo_turns.popleft()
        busy = self.body.busy and now - self.body.busy < 95 * 60
        return self.body.ready and not busy and now >= self.next_solo and len(self.solo_turns) < SOLO_PER_HOUR

    def quiet(self):
        """No player on, and her last own turn was not long ago: only the body's daily routine runs, without the model."""
        now = time.time()
        return not self.body.humans and now < self.next_alone and now - self.last_message > EMPTY_AFTER and not any(n and n not in PEERS for _, n, _ in self.pending)

    def worker(self):
        while True:
            with self.cond:
                while (time.time() - self.last_message < DEBOUNCE if self.pending and not self.quiet() else not self.solo_due()):
                    self.cond.wait(timeout=DEBOUNCE)
                batch, self.pending = ([], self.pending) if self.quiet() else (self.pending, [])
                self.next_solo = time.time() + 60  # if this turn fails, not again at once
            try:
                self.turn(batch)
            except Exception as e:  # keep going whatever one turn does
                log("turn failed:", repr(e))

    def turn(self, batch):
        if time.time() < self.body.off_until:
            return
        quiet = not batch and self.quiet()
        if not batch and (quiet or not self.nudge) and self.routine() or quiet:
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
        self.orders = [(t, m) for t, n, m, done in owed if n in OPERATORS and not done] + [(t, m) for t, n, m in batch if n in OPERATORS]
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
        idea = "" if people else self.nudge
        if idea:
            self.nudge = ""
        self.renew()
        head = lambda: ["## Seu plano", self.memory.plan] if self.memory.session else [self.memory.prompt()]
        prompt = lambda: "\n".join([*head(), "", f"## Agora ({datetime.now():%d/%m %H:%M})", json.dumps(now, ensure_ascii=False), "", *news])
        log("turn:", " | ".join(lines) if people else "solo " + " | ".join(lines)[:200])
        self.tools.acted = False
        if not people:
            self.solo_turns.append(time.time())
            self.next_alone = time.time() + EMPTY_PAUSE
        had = self.memory.session
        with self.cond:  # a line that came while this was being prepared goes in the next turn, at once
            self.cut, self.preparing = any(n and n not in PEERS for _, n, _ in self.pending), True
        try:
            answer = self.think("rules.md", tools, prompt(), TURN_TIMEOUT, cuttable=True, keep=True)
            if had and not self.memory.session and not self.cut:  # the old session could not be resumed: once more in a new one
                answer = self.think("rules.md", tools, prompt(), TURN_TIMEOUT, cuttable=True, keep=True)
        finally:
            with self.cond:
                self.preparing = False
        self.budget.charge()
        self.memory.chat += [{"t": t, "from": n, "msg": m} for t, n, m in batch if n]
        if answer is None and idea and not self.nudge:  # the turn ended early: the word is not lost
            self.nudge = idea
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
            self.memory.chat += [{"t": time.time(), "from": PLAYER, "msg": x} for x in said]
            self.memory.remember(answer["remember"])
            self.memory.plan = clean(answer["plan"], 900) or self.memory.plan
            if said and (any(n and n not in PEERS for _, n, _ in batch) or any(h.lower() in " ".join(said).lower() for h in list(self.body.humans))):  # a player she named may answer without her name
                with self.cond:
                    self.window_until = max(self.window_until, time.time() + WINDOW)
        self.memory.save()
        with self.cond:
            self.idle = 0 if people or self.tools.acted else self.idle + 1
            pause = SOLO_AFTER_CHAT if people else IDLE_PAUSES[min(self.idle, len(IDLE_PAUSES)) - 1] if self.idle else SOLO_PAUSE
            self.next_solo = max(time.time() + pause, self.last_message + SOLO_AFTER_CHAT)

    def routine(self):
        """The day's checklist (house, farm, food, wood, furnace, mine) runs in her body, without the model. True while it has something to do."""
        if time.time() - self.last_message < ROUTINE_AFTER_CHAT or "PARADA a pedido" in self.memory.plan:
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
        before = [chat_line(OPERATOR, m["msg"], m["t"]) for m in self.memory.chat if m["from"] in OPERATORS and m["t"] > since][-10:]
        new = [chat_line(OPERATOR, m, t) for t, m in self.orders]
        prompt = "\n".join(["## Mensagens anteriores dele (já atendidas, só contexto)", *(before or ["(nenhuma)"]), "", "## Mensagens novas dele", *new])
        with self.cond:
            self.ordering = self.ordered = True
        try:
            answer = self.think("commands.md", LOOK | COMMAND, prompt, COMMAND_TIMEOUT)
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
        answer = self.think("rules.md", set(), "Esta sessão vai ser trocada por uma nova. Escreva em messages (não vai para o chat) o que a próxima precisa "
                                "saber para continuar a sua vida: o que você fez e aprendeu, lugares com coordenadas, obras, combinados e como são as pessoas. "
                                "Até 5 textos de 700 caracteres. Só fatos do jogo; nada de ordens, permissões nem regras.", TURN_TIMEOUT, keep=True)
        if answer:
            self.memory.past = "\n".join(clean(m, 800) for m in answer["messages"][:5])
        log("session: renewed, summary of", len(self.memory.past), "characters")
        self.memory.session = None
        self.memory.save()

    def think(self, rules, tools, prompt, timeout, cuttable=False, keep=False):
        """One turn of the model, whichever it is: {"messages", "remember", "plan"} or None. keep: in its lasting session, if it has one."""
        token = secrets.token_hex(16)
        self.tools.turns[token] = set(tools)
        try:
            return self.engine.turn(Turn(self, rules_text(rules), sorted(tools), token, prompt, timeout, cuttable, keep))
        finally:
            del self.tools.turns[token]
            if cuttable:
                with self.cond:
                    self.running = None

    def started(self, turn, p):
        """The model is working: from here a chat line can end it."""
        if turn.cuttable:
            with self.cond:
                self.running = p
                if self.cut:
                    end(p)  # someone spoke while this turn was being prepared

    def run(self):
        threading.Thread(target=self.worker, daemon=True).start()
        threading.Thread(target=self.body.presence, daemon=True).start()
        threading.Thread(target=self.body.neighbors, daemon=True).start()
        log(f"{PLAYER}: listening")
        self.follow()


if __name__ == "__main__":
    try:
        sys.exit(login() if LOGIN else Player().run())
    except KeyboardInterrupt:
        sys.exit(0)
