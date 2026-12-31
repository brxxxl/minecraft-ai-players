'use strict';
// The player's body: a mineflayer player driven by ai_player.py over stdin/stdout, one JSON object per line.
// She plays survival like anyone: gets hurt, hungry and killed, fights and hunts. There is no
// anti-grief lock: dig, build, chests, machines, items and animals are all free. What picks its own targets (walking,
// collect, tunnels) still goes for natural terrain and her own blocks, so she does not eat a house by accident.
const fs = require('fs');
// Newer servers send enchantments as { enchantments: [{ id, level }] }, which the library hands on as if it were its own list: digging with such a tool then fails.
{
  const items = require('prismarine-item');
  require.cache[require.resolve('prismarine-item')].exports = Object.assign((registry) => {
    const Item_ = items(registry);
    const { get, set } = Object.getOwnPropertyDescriptor(Item_.prototype, 'enchants');
    Object.defineProperty(Item_.prototype, 'enchants', { configurable: true, set, get() { const e = get.call(this); return Array.isArray(e) ? e : (e?.enchantments || []).map(({ id, level }) => ({ name: (registry.enchantments[id] || registry.enchantmentsArray?.find((k) => k.id === id))?.name || '', lvl: level })); } });
    return Item_;
  }, items);
}
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const Move = require('mineflayer-pathfinder/lib/move');
const readline = require('readline');
const { newAsyncContext } = require('quickjs-emscripten');

const NAME = process.env.MC_NAME || 'AI_Player';
// The library's newest well-worn version that knows the copper gear (1.21.9). From 1.21.6 on AuthMe asks for the password in a dialog: answerLogin.
const VERSION = process.env.MC_VERSION || '1.21.11';
const HAS = (plugin) => (process.env.PLUGINS || '').split(',').includes(plugin);  // what the server has besides the plain game
const MAX_BLOCKS = 128;
const JOB_LIMIT = 4 * 60 * 1000;
const SCRIPT_LIMIT = 20 * 60 * 1000;
const SCRIPT_CPU = 1000;  // ms of pure computing between two game actions
const JOB_WAIT = 20 * 1000;
const RANGE = 48;
const UNSAFE = /command_block|structure_block|jigsaw/;  // these run server commands, which only the operator may order
const NATURAL = new Set(('stone granite diorite andesite deepslate tuff calcite dirt coarse_dirt grass_block podzol mycelium ' +
  'rooted_dirt mud clay sand red_sand gravel sandstone red_sandstone snow snow_block ice netherrack basalt blackstone soul_sand ' +
  'soul_soil end_stone moss_block moss_carpet vine short_grass tall_grass fern large_fern dead_bush cactus sugar_cane bamboo ' +
  'melon pumpkin cobweb seagrass tall_seagrass kelp kelp_plant dandelion poppy blue_orchid allium azure_bluet red_tulip ' +
  'orange_tulip white_tulip pink_tulip oxeye_daisy cornflower lily_of_the_valley sunflower lilac rose_bush peony brown_mushroom ' +
  'red_mushroom ancient_debris').split(' '));
const NOT_WORTH_FIGHTING = new Set(['creeper', 'warden', 'wither', 'ender_dragon', 'elder_guardian', 'enderman', 'zombified_piglin', 'piglin']);

let bot = null;
let password = null;
let wanted = false;
let ready = false;
let job = null;
// What is hers, kept across restarts: every block she placed (dimension:x,y,z -> name) and her bed at home.
const STATE = `${process.env.HOME}/body.json`;
let mine = { placed: {}, machines: {}, scaffold: [], bed: null, places: [], design: null, homes: {}, home: null, farm: null, pit: null, graves: [], chests: {}, day: null, rest: 0, move: null };
try { mine = { ...mine, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch (e) { /* first start */ }
// Every farm and house of hers. mine.farm and mine.home are the ones being worked on, otherwise the first of each: always an entry of these lists.
const FARMS = 10;
const HOUSES = 4;
for (const [all, one] of [['farms', 'farm'], ['houses', 'home']]) {
  mine[all] = mine[all] || (mine[one] ? [mine[one]] : []);
  const same = mine[one] && mine[all].find((k) => k.x === mine[one].x && k.z === mine[one].z);
  if (mine[one] && !same) mine[all].push(mine[one]); else mine[one] = same || mine[all][0] || null;
}
let saving = null;
function save() {
  saving = saving || setTimeout(() => { saving = null; fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(mine)); fs.renameSync(`${STATE}.tmp`, STATE); }, 1000);
}
const chat = [];
let chatting = false;
let lastSleep = 0;

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, a, b, d) => Math.min(b, Math.max(a, Number.isFinite(Number(n)) && n !== null && n !== undefined ? Number(n) : d));
const short = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
const key = (p) => `${p.x},${p.y},${p.z}`;
const plain = (s) => String(s ?? '').replace(/^minecraft:/, '').replace(/[^A-Za-z0-9_.]/g, '').slice(0, 40);
const spot = (p) => `${plain(bot.game.dimension)}:${key(p)}`;
const owns = (b) => !!b && mine.placed[spot(b.position)] === b.name;
const own = (b) => { if (b) { mine.placed[spot(b.position)] = b.name; save(); } };
const disown = (p) => { delete mine.placed[spot(p)]; delete mine.machines[spot(p)]; mine.scaffold = mine.scaffold.filter((s) => s !== spot(p)); save(); };
let steps_ = null;  // the walking rules in use
let placing = false;  // a block she means to leave there, not a step on the way
const empty = (b) => !b || /^(air|cave_air|void_air|short_grass|tall_grass|fern|large_fern|snow|water|dead_bush|vine)$/.test(b.name);

function direction(from, to) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const names = ['leste', 'sudeste', 'sul', 'sudoeste', 'oeste', 'noroeste', 'norte', 'nordeste'];
  return names[(Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) + 8) % 8];
}

// ---- the right tool ----
// The library's speed table is wrong in places: ores as if any tool did, leaves and pumpkins without the hoe and the axe.
function fixTools(registry) {
  const m = registry.materials;
  Object.assign(m.incorrect_for_wooden_tool, m['mineable/pickaxe']);  // what it calls the ores and metal blocks
  for (const i of registry.itemsArray) if (/_sword$/.test(i.name)) { m.coweb[i.id] = 15; m.leaves[i.id] = m.gourd[i.id] = 1.5; }
  for (const k of Object.keys(m)) if (k.includes(';')) for (const part of k.split(';')) for (const [id, v] of Object.entries(m[part] || {})) m[k][id] = Math.max(v, m[k][id] || 0);
}
// The fastest one she has, or null when the bare hand is just as good (and not whatever comes first in the bag).
function toolFor(me, block) {
  const time = (type) => block.digTime(type, false, false, false, [], me.entity.effects);
  let best = null;
  let fastest = time(null);
  for (const t of me.inventory.items()) {
    if (!/_(pickaxe|axe|shovel|hoe|sword)$|^shears$/.test(t.name)) continue;
    const took = time(t.type);
    if (took < fastest) { fastest = took; best = t; }
  }
  return best;
}
// A fight, a bite or a creeper in the middle of a block leaves something else in her hand: back to the tool that block asks for.
let swapping = false;
setInterval(() => {
  if (!ready || fighting || dodging || swapping || bot.game.gameMode === 'creative') return;
  const block = bot.targetDigBlock;
  const tool = block && toolFor(bot, block);
  if (!tool || bot.heldItem?.type === tool.type) return;
  swapping = true;
  bot.equip(tool, 'hand').catch(() => {}).finally(() => { swapping = false; });
}, 150);
// Digging by hand looks like it: an empty spot of the bar, if there is one.
function bareHand() {
  const free = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((i) => !bot.inventory.slots[36 + i]);
  if (bot.heldItem && free !== undefined) bot.setQuickBarSlot(free);
}

// ---- connection ----
// AuthMe's login dialog, answered with her own password. Written by hand: the library's layout of this packet lacks the length before the data.
const LOGIN = 'authme:prejoin-login/submit';
function answerLogin(me) {
  const short_ = (t) => { const b = Buffer.from(t); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
  const varint = (n) => { const out = []; do { out.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return Buffer.from(out); };
  const data = Buffer.concat([Buffer.from([10, 8]), short_('password'), short_(password), Buffer.from([0])]);
  const ids = require('minecraft-data')(VERSION).protocol.configuration.toServer.types.packet[1][0].type[1].mappings;
  const id = Object.keys(ids).find((k) => ids[k] === 'custom_click_action');
  me._client.writeRaw(Buffer.concat([varint(Number(id)), varint(LOGIN.length), Buffer.from(LOGIN), varint(data.length), data]));
}

// With an account of its own the player joins servers with online-mode=true. Its sign-in is made beforehand, by login.js.
const ACCOUNT = process.env.MC_AUTH_DIR
  ? { auth: 'microsoft', profilesFolder: process.env.MC_AUTH_DIR, onMsaCode: () => { send({ event: 'error', reason: 'the Minecraft account is not signed in: run ai_player.py with --login-minecraft' }); process.exit(1); } }
  : { auth: 'offline' };

function connect() {
  if (bot || !wanted) return;
  const me = bot = mineflayer.createBot({ host: process.env.MC_HOST || '127.0.0.1', port: Number(process.env.MC_PORT || 25565), username: NAME, version: VERSION, ...ACCOUNT, checkTimeoutInterval: 60000, viewDistance: 6 });
  me.loadPlugin(pathfinder);
  defend(me);
  watchBlasts(me);
  me._client.on('show_dialog', (d) => { if (JSON.stringify(d).includes(LOGIN)) answerLogin(me); });
  me.once('inject_allowed', () => { fixTools(me.registry); me.pathfinder.bestHarvestTool = (block) => toolFor(me, block); });
  me.once('spawn', async () => {
    await sleep(1500);
    if (bot !== me) return;
    if (me.username.toLowerCase() !== NAME.toLowerCase()) { send({ event: 'error', reason: `the account plays as ${me.username}, not ${NAME}: fix "player" in config.json` }); wanted = false; me.quit(); return; }
    // The first time ever it registers instead: AuthMe asks for it in the chat, and keeps both commands out of the log.
    me.on('messagestr', (text) => { if (/\/register/i.test(text) && !me.registered) { me.registered = true; me.chat(`/register ${password} ${password}`); } });
    if (ACCOUNT.auth === 'offline') me.chat(`/login ${password}`);
    const moves = new Movements(me);
    // On the way she may dig natural ground and bridge with dirt or cobblestone, never through what somebody built, her
    // own walls included: of hers, only the dirt steps.
    const breakable = moves.safeToBreak.bind(moves);
    moves.safeToBreak = (b) => !!b && !!b.position && (owns(b) ? mine.scaffold.includes(spot(b.position)) : NATURAL.has(b.name) || b.name.endsWith('_leaves')) && (diggingOut || !(crust(b.position) || underHome(b.position)) || mine.scaffold.includes(spot(b.position))) && breakable(b);
    // Never straight down, but for taking back the dirt step she stands on.
    const down = moves.getMoveDown.bind(moves);
    moves.getMoveDown = (node, next) => {
      if (mine.scaffold.includes(`${plain(me.game.dimension)}:${node.x},${node.y - 1},${node.z}`)) down(node, next);
      else if (me.blockAt(new Vec3(node.x, node.y - 1, node.z))?.name === 'ladder') next.push(new Move(node.x, node.y - 1, node.z, node.remainingBlocks, 1));
    };
    downLadders(me);
    moves.digCost = 3;
    moves.placeCost = 12;
    moves.canOpenDoors = true;
    moves.exclusionAreasPlace.push((b) => { const f = b.position && onField(b.position); return f && f.way && empty(me.blockAt(new Vec3(f.x + f.way[0], f.y + 1, f.z + f.way[1]))) ? 100 : 0; });  // no bridge over her own fence: there is a gap to walk through
    moves.entitiesToAvoid.add('creeper');
    throughDoors(me, moves);
    me.pathfinder.setMovements(moves);
    steps_ = moves;
    me.pathfinder.thinkTimeout = 5000;
    await sleep(1500);
    if (bot !== me) return;
    ready = true;
    send({ event: 'spawn' });
  });
  // She counts for the night to pass: when somebody goes to bed ("1/3 players sleeping"), she does too.
  me.on('message', (msg, position) => {
    if (position !== 'game_info' || !/^sleep\.players_sleeping|players sleeping/.test(`${msg.translate || ''} ${msg}`)) return;
    if (!ready || me.isSleeping || (job && !job.done && job.name === 'dormir') || Date.now() - lastSleep < 15000) return;
    lastSleep = Date.now();
    ops.sleep().then((r) => send({ event: 'slept', result: r }), (e) => send({ event: 'slept', result: { ok: false, error: e.message } }));
  });
  me.on('blockPlaced', (was, now) => {
    own(now);
    if (now && !placing) { mine.scaffold.push(spot(now.position)); save(); }  // the pathfinder's own steps and bridges
  });
  me.on('death', () => {
    lives++;
    const p = short(me.entity.position);
    const hunting = (job && !job.done && job.name === 'lápide') || mine.graves.some((g) => g.dimension === plain(me.game.dimension) && Math.hypot(g.x - p.x, g.y - p.y, g.z - p.z) < 40);
    mine.fell = hunting ? (mine.fell || 0) + 1 : 0;
    if (job && !job.done) job.cancelled = 'você morreu';
    me.pathfinder.setGoal(null);  // or she comes back to life walking on to where she was going
    me.clearControlStates();
    if (carrying) afterDeath(me, p, plain(me.game.dimension));
    send({ event: 'died', at: { ...p, dimension: plain(me.game.dimension) } });
  });
  // Getting off comes as a list of riders without her, which the library does not read: she would count as riding until the horse is out of sight.
  me._client.on('set_passengers', ({ entityId, passengers }) => {
    const v = me.vehicle;
    if (!v || v.id !== entityId || passengers.includes(me.entity.id)) return;
    v.passengers = (v.passengers || []).filter((e) => e !== me.entity);
    me.entity.vehicle = null;
    me.vehicle = null;
    me.emit('dismount', v);
  });
  me.on('kicked', (reason) => send({ event: 'kicked', reason: JSON.stringify(reason).slice(0, 300) }));
  me.on('error', (e) => send({ event: 'error', reason: String((e && e.message) || e).slice(0, 300) }));
  me.on('end', (reason) => {
    if (bot !== me) return;
    bot = null;
    ready = false;
    if (job) job.cancelled = true;
    send({ event: 'end', reason: String(reason) });
    if (wanted) setTimeout(connect, 15000);
  });
}

// ---- chat: at most 250 characters a line, never a command ----
function say(lines) {
  for (const line of lines) chat.push(String(line).replace(/^[\s/]+/, '').slice(0, 250));
  if (chatting) return;
  chatting = true;
  (async () => {
    while (chat.length) {
      const line = chat.shift();
      if (line && ready) bot.chat(line);
      await sleep(1300);
    }
    chatting = false;
  })();
}

// ---- helpers ----
function player(name) {
  const hit = Object.keys(bot.players).find((n) => n.toLowerCase() === String(name).toLowerCase());
  const e = hit && bot.players[hit].entity;
  if (!e) throw new Error(`${plain(name)} não está à vista (longe demais ou offline); use ask_tpa se estiver longe`);
  return e;
}

// A Slimefun item is a vanilla item with an id inside; everywhere here that id is its name (SYNTHETIC_DIAMOND).
const isBundle = (i) => /(^|_)bundle$/.test(i.name);
function idOf(item) {
  if (isBundle(item)) return item.name;  // it carries the ids of what is in it
  const m = /"slimefun:slimefun_item":\{"type":"string","value":"([A-Z0-9_]+)"/.exec(JSON.stringify(item.components || item.nbt || ''));
  if (m) return m[1];
  // The mini blocks of this server are all heads: told apart by the name they carry, "Mini Oak Log" -> mini_oak_log.
  const mini = item.name === 'player_head' ? label(item) : '';
  return /^Mini /.test(mini) ? mini.toLowerCase().replace(/[^a-z0-9]+/g, '_') : item.name;
}

function itemNamed(name) {
  return bot.inventory.items().find((i) => idOf(i) === plain(name));
}

// A click whose answer is the server's whole window: with a state id that is never right, the server does the click and
// sends everything back, so what she thinks she has is always what she has.
async function click(slot, button = 0, mode = 0) {
  const w = bot.currentWindow || bot.inventory;
  const me = bot;
  const event = `setWindowItems:${w.id}`;
  let timer;
  let done;
  const synced = new Promise((resolve, reject) => { done = resolve; me.once(event, done); timer = setTimeout(() => reject(new Error('o servidor não respondeu ao clique')), 3000); });
  me._client.write('window_click', { windowId: w.id, stateId: -1, slot, mouseButton: button, mode, changedSlots: [], cursorItem: Item().toNotch(w.selectedItem) });
  // One click can bring several updates and the last one counts, so it waits for the contents to stay the same. Not for
  // silence: the server can resend an unchanged slot every tick, and waiting for that to end would hang.
  const look = () => [w.selectedItem, ...w.slots].map((i) => (i ? `${i.type}x${i.count}` : '')).join();
  try {
    await synced;
    const from = Date.now();
    let last = from;
    let seen = look();
    while (Date.now() - last < 70 && Date.now() - from < 1000) {
      await sleep(20);
      const now = look();
      if (now !== seen) { seen = now; last = Date.now(); }
    }
  } finally {
    clearTimeout(timer);
    me.removeListener(event, done);
  }
  return w;
}
const Item = () => require('prismarine-item')(bot.registry);
const slotsOf = (w) => w.slots.slice(w.inventoryStart, w.inventoryEnd);

// ---- bundles: many small stacks in one slot. Only loose things go in; what her work counts on stays where it is counted ----
const bundles = () => bot.inventory.items().filter((i) => isBundle(i) && i.slot >= 9 && i.slot < 45);
const inBundle = (i) => ((i.components || []).find((c) => c.type === 'bundle_contents')?.data?.contents || []).filter((x) => x.itemCount).map((x) => ({ ...bot.registry.items[x.itemId], count: x.itemCount }));
const roomIn = (i) => 64 - inBundle(i).reduce((n, x) => n + x.count * (64 / (x.stackSize || 64)), 0);
const bundled = () => bundles().flatMap(inBundle).reduce((o, x) => ({ ...o, [x.name]: (o[x.name] || 0) + x.count }), {});
const STAYS_OUT = /torch|coal|^stick$|^dirt$|cobblestone|_planks$|_(log|stem)$|_ingot$|^raw_|_table$|furnace|chest|barrel|ladder|_door$|fence|_bed$|bucket|bundle|boat|arrow|wheat|_seeds$|^stone$|^glass$|^sand$|map|book|bottle|potion|player_head/;
const loose = () => {
  const plan = new Set(mine.design && !mine.design.done ? (mine.design.legend || []).map((l) => plain(l.block)) : []);
  return bot.inventory.items().filter((i) => i.slot >= 9 && i.slot < 45 && i.stackSize >= 16 && idOf(i) === i.name && !STAYS_OUT.test(i.name) && !edible(i) && !plan.has(i.name) && i.count * (64 / i.stackSize) <= 40).sort((a, b) => a.count - b.count);
};
async function fillBundles(me) {
  const packed = {};
  if (bot.currentWindow) return packed;
  for (const { slot } of bundles()) {
    for (const { slot: from, name, count: n } of loose()) {
      if (me) check(me);
      const [b, i] = [bot.inventory.slots[slot], bot.inventory.slots[from]];
      if (!b || !isBundle(b) || i?.name !== name || n * (64 / i.stackSize) > roomIn(b)) continue;
      await click(from);
      await click(slot);
      if (bot.inventory.selectedItem) await click(from); else packed[name] = (packed[name] || 0) + n;
    }
  }
  return packed;
}
async function emptyBundles(me) {
  const out = {};
  if (bot.currentWindow) return out;
  for (const { slot } of bundles()) {
    for (let i = 0; i < 64 && bot.inventory.emptySlotCount() > 1; i++) {
      if (me) check(me);
      const b = bot.inventory.slots[slot];
      if (!b || !isBundle(b) || !inBundle(b).length) break;
      const free = bot.inventory.slots.findIndex((s, k) => k >= 9 && k < 45 && !s);
      await click(slot, 1);
      const got = bot.inventory.selectedItem;
      if (!got || isBundle(got)) { if (got) await click(slot); break; }
      out[got.name] = (out[got.name] || 0) + got.count;
      await click(free);
    }
  }
  return out;
}
const BUNDLES = 2;
async function makeBundles(me) {
  let made = 0;
  while (bundles().length < BUNDLES && ['leather', 'string'].every((n) => count(n) + inChests(n, 64) + (bundled()[n] || 0))) {
    await bring({ leather: 1, string: 1 }, me);
    const had = bundles().length;
    await ops.craft({ item: 'bundle', count: 1 }, me);
    if (bundles().length <= had) break;
    made++;
  }
  return made;
}

async function craftOnce(recipe, w, width) {
  const cells = new Map();  // ingredient id -> grid slots
  const want = (id, slot) => { if (id >= 0) cells.set(id, [...(cells.get(id) || []), slot]); };
  if (recipe.inShape) recipe.inShape.forEach((row, y) => row.forEach((c, x) => want(c.id, 1 + x + width * y)));
  else recipe.ingredients.forEach((c, i) => want(c.id, 1 + i));
  try {
    for (const [id, slots] of cells) {
      for (const slot of slots) {
        const from = slotsOf(w).find((i) => i && i.type === id && idOf(i) === i.name);
        if (!from) throw new Error('faltou material');
        const source = from.slot;
        await click(source);
        await click(slot, 1);
        if (w.selectedItem) await click(source);
      }
    }
    for (let i = 0; i < 10 && !w.slots[0]; i++) await sleep(50);
    if (!w.slots[0]) throw new Error('o servidor não deu resultado para essa receita');
    await click(0, 0, 1);
    if (w.slots[0] && !bot.inventory.emptySlotCount()) throw new Error('inventário cheio: guarde coisas num baú antes');
  } finally {
    for (let s = 1; s <= width * width; s++) if (w.slots[s]) await click(s, 0, 1);
  }
}

// The name a menu shows on an item, without colors or anything odd a player could have written.
function label(item) {
  const c = (item.components || []).find((x) => /^(custom_name|item_name)$/.test(x.type));
  if (!c) return '';
  const words = [];
  JSON.stringify(c.data, (k, v) => { if ((k === 'text' || k === '') && typeof v === 'string') words.push(v); else if ((k === 'text' || k === '') && v && typeof v.value === 'string') words.push(v.value); return v; });
  return words.join('').replace(/§./g, '').replace(/[^\p{L}\p{N} .:%+()/-]/gu, '').trim().slice(0, 60);
}

function count(name) {
  return bot.inventory.items().filter((i) => idOf(i) === plain(name)).reduce((n, i) => n + i.count, 0);
}

// Natural terrain or hers: what she may break without having been pointed at it.
function mayDig(block) {
  if ((mine.trees || []).some((t) => Math.abs(t.x - block.position.x) < 4 && Math.abs(t.z - block.position.z) < 4 && block.position.y >= t.y) && /_(log|leaves|sapling)$/.test(block.name)) return false;  // planted to look at
  if (owns(block) || (/_bed$|_door$/.test(block.name) && FACES.some((f) => { const b = bot.blockAt(block.position.plus(f)); return b && b.name === block.name && owns(b); }))) return true;
  if (NATURAL.has(block.name) || block.name.endsWith('_ore') || block.name.endsWith('_leaves')) return true;
  if (/_(log|stem)$/.test(block.name)) {  // a tree, not a wall: natural leaves close by, or a bare trunk on earth with nothing built around
    if (bot.findBlock({ point: block.position, maxDistance: 6, matching: (b) => /_leaves$|_wart_block$/.test(b.name) })) return true;
    let foot = block.position;
    while (/_(log|stem)$/.test(bot.blockAt(foot.offset(0, -1, 0))?.name || '')) foot = foot.offset(0, -1, 0);
    if (!/^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mud|moss_block|crimson_nylium|warped_nylium|netherrack)$/.test(bot.blockAt(foot.offset(0, -1, 0))?.name || '')) return false;
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) for (let y = 0; y <= 4; y++) {
      const b = bot.blockAt(foot.offset(x, y, z));
      if (b && b.boundingBox === 'block' && !NATURAL.has(b.name) && !/_(log|stem|leaves)$/.test(b.name)) return false;
    }
    return true;
  }
  return false;
}

function check(me) {
  if (me.cancelled) throw new Error(me.cancelled === true ? 'interrompido' : me.cancelled);
  if (Date.now() - me.started > me.limit) throw new Error('passou do tempo limite');
  if (!ready) throw new Error('fora do jogo');
}

// Now and then her client and the server stop agreeing, after a death above all: no step is taken anywhere, and only
// joining again cures it. So many walks in a row that did not leave the spot, and she does; not twice for one spot, that may be walled in.
let wedges = [];
let rejoined = null;
function noStep() {
  const p = bot.entity.position.clone();
  const near = (q) => q.distanceTo(p) < 1.5;
  wedges = [...wedges.filter((w) => near(w.p) && Date.now() - w.t < 10 * 60000), { p, t: Date.now() }];
  if (wedges.length < 6 || (rejoined && near(rejoined.p) && Date.now() - rejoined.t < 30 * 60000)) return;
  wedges = [];
  rejoined = { p, t: Date.now() };
  send({ event: 'stuck', at: key(short(p)), health: bot.health, vehicle: !!bot.vehicle, sleeping: !!bot.isSleeping, physics: bot.physicsEnabled, ground: bot.entity.onGround, keys: Object.keys(bot.controlState).filter((k) => bot.getControlState(k)), window: bot.currentWindow?.type || null });
  bot.quit();
}

// goto that gives up: the library can wait forever, on a path that never ends or wedged against the side of a hole.
let lives = 0;  // counts her deaths: a walk belongs to the life it began in
async function walk(goal, ms = 60000, again = true) {
  const life = lives;
  const me = bot;
  if (onPost()) await center();
  let wedged = false;
  let at = me.entity.position.clone();
  let since = Date.now();
  const timer = setTimeout(() => me.pathfinder.setGoal(null), ms);
  let fight = null;
  const watch = setInterval(() => {
    if (bot !== me) { me.pathfinder.setGoal(null); return; }  // she left the game: nothing would ever end the walk of a body that is gone
    if (!fight && !fighting && !caring && !dodging && ready && me.game.gameMode === 'survival' && !wet(me.entity.position) && foe()) fight = upkeep().finally(() => { fight = null; });  // hit back first, then go on
    if (me.entity.position.distanceTo(at) > 0.4 || me.targetDigBlock || fight) { at = me.entity.position.clone(); since = Date.now(); }
    else if (Date.now() - since > 7000) { wedged = true; me.pathfinder.setGoal(null); }
  }, 250);
  try {
    for (let i = 0; ; i++) {
      if (dodging) await dodging;
      if (fight) await fight;
      if (life !== lives) throw new Error('você morreu');  // or she would go on from her bed to where she fell, with nothing on
      try { await me.pathfinder.goto(goal); if (!fight) break; } catch (e) { if ((!dodging && !fight) || bot !== me || life !== lives || i > 12) throw e; }  // a creeper broke it off: the same way again after
    }
  } catch (e) {
    if (wedged && bot === me) { await center(); if (!again) { noStep(); throw new Error('travei no caminho'); } } else throw e;
  } finally { clearTimeout(timer); clearInterval(watch); }
  if (wedged && again && life === lives) await walk(goal, ms, false);  // from the middle of the block it mostly goes
}

// Pressed into the corner of a fence, the block she counts as being on is the fence itself, and every way out of it leads
// through the post: then the middle that counts is that of the free block her body reaches into.
const POST = /_fence$|_wall$|_pane$|^iron_bars$/;
const onPost = () => POST.test(bot.blockAt(bot.entity.position.floored())?.name || '');
function ownCell() {
  const at = bot.entity.position;
  if (!onPost()) return at.floored();
  const free = [];
  for (const dx of [-0.29, 0.29]) for (const dz of [-0.29, 0.29]) {
    const q = at.offset(dx, 0, dz).floored();
    if (bot.blockAt(q)?.boundingBox === 'empty' && bot.blockAt(q.offset(0, 1, 0))?.boundingBox === 'empty') free.push(q);
  }
  const off = (q) => Math.hypot(q.x + 0.5 - at.x, q.z + 0.5 - at.z);
  return free.sort((a, b) => off(a) - off(b))[0] || at.floored();
}
// To the middle of the block she is on: half over an edge she can neither walk on nor climb.
async function center() {
  const p = ownCell().offset(0.5, 0, 0.5);
  bot.setControlState('sneak', true);
  try {
    for (let i = 0; i < 30; i++) {
      const at = bot.entity.position;
      if (Math.hypot(p.x - at.x, p.z - at.z) < 0.12) break;
      await bot.look(Math.atan2(at.x - p.x, at.z - p.z), 0, true);
      bot.setControlState('forward', true);
      await sleep(60);
      bot.setControlState('forward', false);
      await sleep(40);
    }
  } finally { if (bot) { bot.setControlState('forward', false); bot.setControlState('sneak', false); } }
}

// The y of the ground in a column: the highest solid block from `top` down, null if there is none.
function surface(x, z, top, depth = 40) {
  for (let y = top; y > top - depth; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (b && !empty(b) && b.boundingBox === 'block' && !b.name.endsWith('_leaves')) return y;
  }
  return null;
}

// In a hole: walking, jumping one block and dropping up to three, she reaches only a few cells.
function inHole() {
  if (wet(bot.entity.position)) return false;
  const free = (p) => { const b = bot.blockAt(p); return !b || b.boundingBox === 'empty' || /_door$|_gate$/.test(b.name); };
  const from = bot.entity.position.floored();
  if (!free(from)) return false;  // on a slab, a bed or the like
  const seen = new Set([key(from)]);
  const next = [from];
  while (next.length && seen.size < 40) {
    const at = next.shift();
    for (const d of SIDEWAYS) {
      let to = at.plus(d);
      if (!free(to.offset(0, 1, 0))) continue;
      if (!free(to)) { if (!free(to.offset(0, 2, 0)) || !free(at.offset(0, 2, 0))) continue; to = to.offset(0, 1, 0); }
      for (let i = 0; i < 3 && free(to.offset(0, -1, 0)); i++) to = to.offset(0, -1, 0);
      if (free(to.offset(0, -1, 0)) || seen.has(key(to))) continue;
      seen.add(key(to));
      next.push(to);
    }
  }
  return seen.size < 40;
}

// Out of a hole by her own hands: cut a step in the wall, jump on it, and again, turning when a side is blocked.
async function climbOut(me) {
  let steps = 0;
  let way = null;
  await fillUp(me);  // a hole in the open is filled, not widened
  const under = buried() && !!mine.homes.casa;  // from below she never comes out through the ground: there is /home
  while (inHole() && steps < 40) {
    check(me);
    await center();
    const at = bot.entity.position.floored();
    const cut = (d) => [at.offset(0, 2, 0), at.plus(d).offset(0, 1, 0), at.plus(d).offset(0, 2, 0)];
    const bad = (p) => FACES.some((f) => /^(lava|water)$/.test(bot.blockAt(p.plus(f))?.name || ''));
    const ok = (d) => bot.blockAt(at.plus(d))?.boundingBox === 'block' && cut(d).every((p) => { const b = bot.blockAt(p); return b && !bad(p) && !(under && crust(p)) && (b.boundingBox === 'empty' || NATURAL.has(b.name) || b.name.endsWith('_ore')); });
    way = [way, ...SIDEWAYS].find((d) => d && ok(d));
    if (!way) break;
    for (const p of cut(way)) { const b = bot.blockAt(p); if (b.boundingBox !== 'empty') { const t = bot.pathfinder.bestHarvestTool(b); if (t) await bot.equip(t, 'hand'); await bot.dig(b, true); disown(p); } }
    const to = at.plus(way);
    await bot.lookAt(to.offset(0.5, 2.6, 0.5), true);
    bot.setControlState('forward', true);
    bot.setControlState('jump', true);
    for (let i = 0; i < 25 && !(bot.entity.position.floored().equals(to.offset(0, 1, 0)) && bot.entity.onGround); i++) await sleep(60);
    bot.clearControlStates();
    if (bot.entity.position.y < at.y + 0.9) { if (steps++ > 30) break; way = SIDEWAYS[(SIDEWAYS.indexOf(way) + 1) % 4]; } else steps++;
  }
  return !inHole();
}

// ---- the ground people walk on is not dug, and the mine has one way in and out ----
const TREE = /_leaves$|_log$|_stem$|_wood$/;
let diggingOut = false;  // the last resort of somebody shut in below, with no way to the entrance and no home
// The few blocks of ground under the open sky: what a hole in the street is made in.
function crust(p, deep = 4) {
  if (plain(bot.game.dimension) !== 'overworld') return false;
  const b = bot.blockAt(p);
  if (!solid(b) || TREE.test(b.name)) return false;
  for (let y = deep + 1; y <= 40; y++) { const o = bot.blockAt(p.offset(0, y, 0)); if (solid(o) && !TREE.test(o.name)) return false; }
  return true;
}
// The ground right under her own houses and farms.
// Ground under a floor, of anyone's: what holds the houses up is never dug away.
const cellarOf = (p) => underHome(p) || (inVillage(p) && p.y > (mine.homes.casa?.y ?? 64) - 10);
function underHome(p) {
  if (plain(bot.game.dimension) !== 'overworld') return false;
  return mine.houses.some((k) => k.size && p.x >= k.x - 2 && p.x <= k.x + k.size + 1 && p.z >= k.z - 2 && p.z <= k.z + k.size + 1 && p.y > k.y - 6 && p.y < k.y + 1)
    || mine.farms.some((f) => f.dimension === 'overworld' && Math.abs(p.x - f.x) <= f.r + 2 && Math.abs(p.z - f.z) <= f.r + 2 && p.y > f.y - 5 && p.y <= f.y);
}
// Within m blocks of where the two of them live and walk: houses, farms, paths, rails.
// Free works go up far from where the two of them live; near it only what a player asked for, by name.
const ART_AWAY = 120;
const askedFor = (who) => !!who && plain(who) !== plain(bot.username) && plain(who) !== plain(PEER || '') && Object.keys(bot.players).some((k) => plain(k) === plain(who));
function lived() {
  const c = mine.homes.casa;
  return [...mine.houses.filter((h) => h.size).map((h) => ({ x: h.x + h.size / 2, z: h.z + h.size / 2 })), ...NEIGHBOR.map(([x1, z1, x2, z2]) => ({ x: (x1 + x2) / 2, z: (z1 + z2) / 2 })), ...(c && c.dimension === 'overworld' ? [c] : [])];
}
function artPlace({ x, z, layers }, who) {
  if (plain(bot.game.dimension) !== 'overworld' || askedFor(who)) return;
  const old = mine.design;
  if (old && !old.done && Math.hypot(old.x - x, old.z - z) < 24) return;  // the one she is on
  const at = { x: x + (layers[0]?.[0]?.length || 0) / 2, z: z + (layers[0]?.length || 0) / 2 };
  const homes = lived();
  const away = Math.min(Infinity, ...homes.map((h) => Math.hypot(h.x - at.x, h.z - at.z)));
  if (away >= ART_AWAY) return;
  const mid = homes[0];
  const turn = Math.random() * 6.28;
  const spots = [0, 1, 2].map((k) => `${Math.round(mid.x + 170 * Math.cos(turn + k * 2.1))},${Math.round(mid.z + 170 * Math.sin(turn + k * 2.1))}`);
  throw new Error(`aqui não: fica a ${Math.round(away)} blocos das casas, e obra livre é a pelo menos ${ART_AWAY}. Junte o material e comida, ande até um lugar novo (por exemplo x,z ${spots.join(' ou ')}, ou outro que você ache bonito), veja find_flat lá e mande a planta. Só se um jogador pediu a obra aqui: asked_by com o nome dele`);
}
function inVillage(p, m = 12) {
  if (plain(bot.game.dimension) !== 'overworld') return false;
  if (nextDoor(p, m) || footprint(p, m)) return true;
  return [mine.path?.tiles || [], ...allTracks().map((t) => t.cells || [])].some((l) => l.some((c) => { const [x, z] = Array.isArray(c) ? [c[0], c[2]] : [c.x, c.z]; return Math.abs(x - p.x) <= m && Math.abs(z - p.z) <= m; }));
}
// How much of the ring around a box of ground stays standing at its height: near 1, digging it leaves a hole.
function ringed(list) {
  const mine_ = new Set(list.map(key));
  let walls = 0;
  let all = 0;
  for (const p of list) for (const d of SIDEWAYS) { const q = p.plus(d); if (mine_.has(key(q))) continue; all++; if (solid(bot.blockAt(q))) walls++; }
  return all ? walls / all : 0;
}
// Rock overhead, not a roof. What she put there herself says nothing: over a step of hers in the mine there is rock again.
function buried(p = bot.entity.position.floored()) {
  for (let y = 2; y <= 40; y++) { const b = bot.blockAt(p.offset(0, y, 0)); if (solid(b) && !TREE.test(b.name) && !owns(b)) return (NATURAL.has(b.name) || b.name.endsWith('_ore')); }
  return false;
}
// Down in the mine, or in a cave by it.
function below(p = bot.entity.position.floored()) {
  const m = mine.pit;
  if (inAnnex(p)) return false;  // her cellar is home, not the mine
  if (!m || m.dimension !== plain(bot.game.dimension) || p.y > m.y - 4 || Math.hypot(m.x - p.x, m.z - p.z) > 160) return false;
  const dug = [`${m.x},${m.y},${m.z}`, ...(m.bottom ? [key(m.bottom)] : []), ...(m.path || []).flatMap((s) => [s.from, s.to])].map((s) => s.split(',').map(Number));
  if (!dug.some(([x, , z]) => Math.hypot(x - p.x, z - p.z) < 32)) return false;
  return buried(p);
}
// Along what is already dug, on foot: with digging left out the way is found at once, however long. True when she got there.
async function onFoot(p, r, ms, me) {
  const s = steps_;
  const think = bot.pathfinder.thinkTimeout;
  const dig_ = s.canDig;
  try {
    s.canDig = false;
    bot.pathfinder.thinkTimeout = 12000;
    await walk(new goals.GoalNear(p.x, p.y, p.z, r), ms);
  } catch (e) { check(me); } finally { s.canDig = dig_; if (bot) bot.pathfinder.thinkTimeout = think; }
  return bot.entity.position.floored().distanceTo(new Vec3(p.x, p.y, p.z)) < r + 1.6;
}
// The way through the mine, leg by leg from its own map: straight to the entrance it is a hundred and more blocks up, and the search ends before it finds it.
function mineWay(p) {
  const pt = (s) => new Vec3(...s.split(',').map(Number));
  const legs = (mine.pit.path || []).filter((l) => l.from !== l.to).map((l) => ({ a: pt(l.from), b: pt(l.to) }));
  const close = (l, q) => { const d = l.b.minus(l.a); const t = clamp(q.minus(l.a).dot(d) / d.dot(d), 0, 1, 0); const c = l.a.plus(d.scaled(t)); return { c, t, away: c.distanceTo(q) }; };
  const nearest = (q, n) => { let best = null; for (let i = 0; i < n; i++) { const x = close(legs[i], q); if (!best || x.away < best.away - 0.5) best = { ...x, i }; } return best; };
  const way = [];
  for (let at = nearest(p, legs.length); at; at = nearest(legs[at.i].a, at.i)) {
    const l = legs[at.i];
    const long = l.a.distanceTo(at.c);
    way.push({ p: at.c.rounded(), end: true });
    for (let d = 14; d < long - 6; d += 14) way.push({ p: at.c.plus(l.a.minus(at.c).scaled(d / long)).rounded(), end: false });
    way.push({ p: l.a, end: true });
  }
  way.push({ p: new Vec3(mine.pit.x, mine.pit.y, mine.pit.z), end: true });
  return way.filter((w, i) => !i || !w.p.equals(way[i - 1].p));
}
// What she stepped on down there is part of the stairs: it is not taken back like dirt left lying above.
function keepSteps() {
  const here = `${plain(bot.game.dimension)}:`;
  const left_ = mine.scaffold.filter((s) => { if (!s.startsWith(here)) return true; const p = new Vec3(...s.slice(here.length).split(',').map(Number)); return !(bot.blockAt(p) && below(p)); });
  if (left_.length < mine.scaffold.length) { mine.scaffold = left_; save(); }
}
// Up or down the mine to p by those legs: each on foot, and digging only where one is blocked. True when she got there.
async function alongMine(p, me) {
  const to = new Vec3(p.x, p.y, p.z);
  const mouth = new Vec3(mine.pit.x, mine.pit.y, mine.pit.z);
  const at = () => bot.entity.position.floored();
  const up = at().distanceTo(mouth) < 6 ? [{ p: mouth, end: true }] : mineWay(at());
  const down = to.distanceTo(mouth) < 6 ? [{ p: mouth, end: true }] : mineWay(to);
  let joint = null;
  while (up.length && down.length && up[up.length - 1].p.equals(down[down.length - 1].p)) { joint = up.pop(); down.pop(); }
  const way = [...up, ...(joint ? [joint] : []), ...down.reverse(), { p: to, end: true }];
  const s = steps_;
  const [dig_, blocks, price] = [s.canDig, s.scafoldingBlocks, s.digCost];
  const think = bot.pathfinder.thinkTimeout;
  // Only when the way is whole: half a way ends in the cave next door, among what lives there.
  const whole = async (goal, ms) => {
    for (const { result } of bot.pathfinder.getPathFromTo(s, bot.entity.position, goal, { timeout: ms })) {
      if (result.status !== 'partial') return result.status === 'success';
      await sleep(5);
      check(me);
    }
    return false;
  };
  const hop = async (w, foot) => {
    s.canDig = foot ? false : dig_;
    s.scafoldingBlocks = foot ? [] : blocks;
    s.digCost = foot ? price : 0.1;  // one block out of the way, not a long way round it
    bot.pathfinder.thinkTimeout = foot ? 4000 : 10000;
    const goal = new goals.GoalNear(w.p.x, w.p.y, w.p.z, w.end ? 2 : 3);
    if (await whole(goal, foot ? 4000 : 10000)) await walk(goal, (foot ? 25000 : 40000) + at().distanceTo(w.p) * (foot ? 300 : 2000)).catch(() => check(me));
    const there = at().distanceTo(w.p) < 5;
    keepSteps();
    if (process.env.DEBUG) send({ event: 'hop', to: key(w.p), end: w.end, foot, there, at: key(at()) });
    return there;
  };
  // Where the stairs are blocked, the next few steps of them, straight ahead.
  const ahead = (from, w) => {
    const d = w.p.minus(from);
    const long = d.norm();
    if (long < 7) return null;
    const t = clamp(bot.entity.position.minus(from).dot(d) / d.dot(d), 0, 1, 0);
    return t * long + 5 < long ? { p: from.plus(d.scaled(t + 5 / long)).rounded(), end: false } : null;
  };
  let missed = 0;
  let last = at();
  try {
    for (const w of way) {
      check(me);
      await together(me);
      if (bot.health <= 7 && mine.homes.casa) throw new Error('vida baixa na mina');
      const from = last;
      if (w.end) last = w.p;
      if (await hop(w, true)) { missed = 0; continue; }
      if (!w.end) continue;
      const next = ahead(from, w);
      if (next && await hop(next, false) && await hop(w, true)) { missed = 0; continue; }
      if (await hop(w, false)) { missed = 0; continue; }
      if (++missed > 2) break;
    }
  } finally { s.canDig = dig_; s.scafoldingBlocks = blocks; s.digCost = price; if (bot) bot.pathfinder.thinkTimeout = think; }
  return at().distanceTo(to) < 5;
}
// Up the same stairs she came down by, and by /home when there is no way.
async function outOfMine(me) {
  if (!below()) return true;
  const m = mine.pit;
  const [began, limit] = [Date.now(), me.limit];
  me.limit = Math.max(limit, began - me.started + 10 * 60000);  // the way out does not eat the time of what she goes to do
  try { return await leaveMine(m, me); } finally { me.limit = limit + Date.now() - began; }
}
async function leaveMine(m, me) {
  me.progress = 'saindo pela entrada da mina';
  const go = (p, r, ms) => walk(new goals.GoalNear(p.x, p.y, p.z, r), ms).catch(() => check(me));
  const mouth = new Vec3(m.x, m.y, m.z);
  for (let i = 0, was = Infinity; i < 4 && below(); i++) {  // a fight or a fall breaks it off: again from where she is, while it brings her nearer
    const away = bot.entity.position.distanceTo(mouth);
    if (away > was - 8) break;
    was = away;
    await alongMine(m, me).catch(() => check(me));
    if (bot.health <= 7) break;
  }
  if (below() && mine.homes.casa) await ops.home({ action: 'go', name: 'casa' }, me, true).catch(() => check(me));
  if (!below()) return true;
  if (mine.homes.casa) return false;
  diggingOut = true;
  try { await go(m, 2, 120000); } finally { diggingOut = false; }
  return !below();
}
// Out of a hole under the open sky by filling it: jumps and puts earth under her own feet. It stays, as ground.
async function fillUp(me) {
  let n = 0;
  while (n < 8 && (inHole() || (n && ringed([bot.entity.position.floored()]) > 0.7))) {  // up to level with the ground around
    check(me);
    const at = bot.entity.position.floored();
    for (let y = 2; y <= 24; y++) { const b = bot.blockAt(at.offset(0, y, 0)); if (solid(b)) return n; }
    const what = ['dirt', 'coarse_dirt', 'gravel', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite'].find((k) => count(k));
    const floor = bot.blockAt(at.offset(0, -1, 0));
    if (!what || !solid(floor)) return n;
    await center();
    await bot.equip(itemNamed(what), 'hand');
    await bot.look(bot.entity.yaw, -Math.PI / 2, true);
    placing = true;
    try {
      bot.setControlState('jump', true);
      for (let i = 0; i < 20 && bot.entity.position.y < at.y + 1.05; i++) await sleep(25);
      await bot.placeBlock(floor, new Vec3(0, 1, 0)).catch(() => {});
    } finally { placing = false; if (bot) bot.setControlState('jump', false); }
    await sleep(350);
    if (!solid(bot.blockAt(at))) return n;
    disown(at);
    n++;
  }
  return n;
}

// A long way goes in legs, since only the chunks around her are loaded; water on the way is crossed straight.
// A pillar, a wall or the floor itself was named: the nearest place to stand by it, or null when p is free or far.
function standBy(p) {
  if (!solid(bot.blockAt(p))) return null;
  const stand = (q) => empty(bot.blockAt(q)) && empty(bot.blockAt(q.offset(0, 1, 0))) && solid(bot.blockAt(q.offset(0, -1, 0)));
  const by = [];
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -3; dy <= 4; dy++) { const q = p.offset(dx, dy, dz); if (stand(q)) by.push(q); }
  return by.sort((a, b) => a.distanceTo(p) - b.distanceTo(p))[0] || null;
}
async function travel(x, y, z, me) {
  let fails = 0;
  if (below() && (y === undefined || y === null || y > mine.pit.y - 4) && !(await outOfMine(me))) throw new Error('não achei o caminho até a entrada da mina: home go tira você daqui');
  if (inHole() && !(Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z) < 3 && y <= bot.entity.position.y)) await climbOut(me);
  for (;;) {
    check(me);
    await together(me);
    const at = bot.entity.position;
    const far = Math.hypot(x - at.x, z - at.z);
    const turn = Math.atan2(z - at.z, x - at.x) + [0, 0.7, -0.7, 1.4, -1.4, 0][fails];
    const ux = Math.cos(turn);
    const uz = Math.sin(turn);
    const lake = lakeAhead(ux, uz, fails ? 60 : far);
    if (far <= 40 && !lake && !wet(at)) break;
    await upkeep();
    me.progress = `faltam ${Math.round(far)} blocos`;
    try {
      if (wet(at) || (lake && lake.start <= 3)) {
        const out = Math.min((lake ? lake.start + lake.width : 0) + 2, Math.max(far, 3));
        const [tx, tz] = [at.x + ux * out, at.z + uz * out];
        const how = lake && lake.width >= 12 && boatItem() ? 'by_boat' : 'swimming';
        const went = how === 'by_boat' ? await sail(tx, tz, me) : await swim(tx, tz, me);
        me[how] = Math.round((me[how] || 0) + went);
        if (went < 2) { await ashore(me); fails++; } else fails = 0;
        if (far < 3) break;
      } else {
        const leg = lake ? Math.max(2, lake.start - 1) : Math.min(30, far);
        await walk(new goals.GoalNearXZ(at.x + ux * leg, at.z + uz * leg, lake ? 1 : 6), 40000);
        fails = 0;
      }
    } catch (e) { check(me); fails++; if (process.env.DEBUG) send({ event: 'leg', error: e.message }); }
    if (fails > 5) throw new Error(`travei em ${key(short(bot.entity.position))}${buried() && mine.homes.casa ? ', debaixo da terra: use home go, não cave até a rua' : ''}`);
  }
  if (y !== null && Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z) < 1.5 && Math.abs(y - bot.entity.position.y) < 1.5) return;
  await walk(y === undefined || y === null ? new goals.GoalNearXZ(x, z, 2) : new goals.GoalNear(x, y, z, 1));
  // The library can end without a step taken, on a ledge with no way down: that is not an arrival.
  const end = bot.entity.position;
  if (Math.hypot(x - end.x, z - end.z) > 5) throw new Error(`não saí do lugar: parei em ${key(short(end))}, sem caminho até lá. Se estiver presa, home action go leva você para casa`);
}

// ---- staying alive: eats when hungry and hits back, between the steps of whatever she is doing ----
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew', 'chorus_fruit']);
let caring = false;

// A mob to fight that is on her: in sight within r, or right next to her. One she just failed to reach does not count for a while.
let fighting = 0;
const SHOOTS = /^(skeleton|stray|bogged|parched|pillager|witch|blaze|breeze|illusioner)$/;
const hitHer = (e) => e.struck > Date.now();
function foe(r = 8) {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const seen = (e) => { const to = e.position.offset(0, (e.height || 1.8) * 0.8, 0).minus(eye); return !bot.world.raycast(eye, to.normalize(), eye.distanceTo(e.position)); };
  return bot.nearestEntity((e) => {
    if (!hostile(e) || (NOT_WORTH_FIGHTING.has(e.name) && !(e.name === 'piglin' && hitHer(e))) || (e.spared || 0) > Date.now()) return false;
    const d = e.position.distanceTo(bot.entity.position);
    return d < 4.5 || (d <= (hitHer(e) ? 28 : SHOOTS.test(e.name) ? Math.max(r, 16) : r) && (seen(e) || (hitHer(e) && d < 16)));
  });
}

async function eat(name) {
  if (fighting || foe()) throw new Error('tem mob em cima de você: acabe a luta (fight) e coma depois');
  const good = bot.inventory.items().filter((i) => bot.registry.foodsByName[i.name] && !BAD_FOOD.has(i.name) && !/golden/.test(i.name));
  if (name && BAD_FOOD.has(plain(name)) && (good.length || bot.food > 6)) throw new Error(`${plain(name)} faz mal: só com fome 6 ou menos e sem outra comida`);
  const foods = name ? bot.inventory.items().filter((i) => i.name === plain(name)) : good.length || bot.food > 3 ? good : bot.inventory.items().filter((i) => i.name === 'rotten_flesh');
  const food = foods.sort((a, c) => (bot.registry.foodsByName[c.name]?.foodPoints || 0) - (bot.registry.foodsByName[a.name]?.foodPoints || 0))[0];
  if (!food) throw new Error(name ? `você não tem ${plain(name)}` : 'você não tem comida');
  await bot.equip(food, 'hand');
  await bot.consume();
  return food.name;
}

async function upkeep() {
  if (caring || !ready) return;
  caring = true;
  try {
    if (headUnder() && bot.oxygenLevel <= 8 && sinking !== 'down') await breathe();
    if (dodging) await dodging;
    for (let i = 0, threat; i < 6 && ready && (threat = foe()); i++) {  // all of them first, food after
      if (bot.health > HURT) await strike(threat, 12000); else await retreat();
    }
    if (bot.food <= 14 || (bot.health < 14 && bot.food < 20)) await eat().catch(() => {});
    if (bot.inventory.emptySlotCount() < 10 && bot.game.gameMode === 'survival' && !bot.currentWindow && !bot.inventory.selectedItem) await fillBundles();
  } catch (e) { /* the job goes on */ } finally { caring = false; }
}

// Low on health she runs, and eats once nothing is on her; if it keeps up with her, she turns and fights to the end.
const HURT = 8;
async function retreat() {
  const from = bot.nearestEntity((e) => hostile(e) && e.position.distanceTo(bot.entity.position) < 16);
  if (from) await walk(new goals.GoalInvert(new goals.GoalNear(from.position.x, from.position.y, from.position.z, 24)), 6000).catch(() => {});
  for (let i = 0, still; i < 4 && ready && (still = foe()); i++) await strike(still, 12000, null, true);
  if (bot.food < 20) await eat().catch(() => {});
}

// ---- water: the pathfinder finds no way through it, so she crosses it herself, swimming or by boat ----
const wet = (p) => /^(water|kelp|kelp_plant|seagrass|tall_seagrass|bubble_column)$/.test(bot.blockAt(p)?.name || '');
const headUnder = () => wet(bot.entity.position.offset(0, 1.6, 0));

// Height of the water in a column if that is what is on top there, else null.
function waterTop(x, z, y0) {
  for (let y = Math.floor(y0) + 8; y > y0 - 16; y--) {
    const p = new Vec3(Math.floor(x), y, Math.floor(z));
    const b = bot.blockAt(p);
    if (!b) return null;
    if (wet(p)) return y;
    if (b.boundingBox !== 'empty') return null;
  }
  return null;
}

// Water along a direction: how far it starts and how wide it is.
function lakeAhead(ux, uz, reachable) {
  const at = bot.entity.position;
  let start = 0;
  for (let i = 0; i <= Math.min(110, reachable); i++) {
    const top = waterTop(at.x + ux * i, at.z + uz * i, at.y);
    if (top !== null && !start) start = i || 1;
    if (top === null && start) return i - start >= 3 ? { start, width: i - start } : null;
    if (!start && i > 32) return null;
  }
  return start ? { start, width: Math.floor(Math.min(110, reachable)) - start } : null;
}

// Real swimming: sprinting just under the surface in a straight line, coming up for air, and out at the bank.
async function swim(x, z, me, ms = 60000) {
  const self = bot;
  const from = bot.entity.position.clone();
  const until = Date.now() + ms;
  let up = false;
  const tick = () => {
    const p = self.entity.position;
    const d = Math.hypot(x - p.x, z - p.z) || 1;
    const top = waterTop(p.x, p.z, p.y);
    const v = self.entity.velocity;
    const ahead = new Vec3(p.x + ((x - p.x) / d) * 0.9, p.y, p.z + ((z - p.z) / d) * 0.9);
    const bank = [0, 1].some((h) => self.blockAt(ahead.offset(0, h, 0))?.boundingBox === 'block');
    if (self.oxygenLevel <= 6) up = true; else if (self.oxygenLevel >= 18) up = false;
    if (top === null && !bank) return;
    v.x = ((x - p.x) / d) * 0.24;
    v.z = ((z - p.z) / d) * 0.24;
    if (bank) v.y = 0.36;
    else if (top !== null) v.y = Math.max(-0.2, Math.min(0.25, ((up || d < 4 ? top - 0.2 : top - 1) - p.y) * 0.4));
  };
  bot.pathfinder.setGoal(null);
  bot.on('physicsTick', tick);
  bot.setControlState('forward', true);
  bot.setControlState('sprint', true);
  let best = Infinity;
  let since = Date.now();
  try {
    while (ready && Date.now() < until) {
      if (me) check(me);
      const p = bot.entity.position;
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < 0.8 || (!wet(p) && !wet(p.offset(0, -0.6, 0)) && bot.entity.onGround && p.distanceTo(from) > 2)) break;
      if (d < best - 0.5) { best = d; since = Date.now(); } else if (Date.now() - since > 4000) break;
      await bot.look(Math.atan2(-(x - p.x), -(z - p.z)), wet(p) && !up ? -0.1 : 0.2, true);
      await sleep(100);
    }
  } finally {
    self.removeListener('physicsTick', tick);
    if (bot === self) self.clearControlStates();
  }
  return bot.entity.position.distanceTo(from);
}

const boatItem = () => bot.inventory.items().find((i) => /_(boat|raft)$/.test(i.name));
const boatNear = () => bot.nearestEntity((e) => /boat|raft/.test(e.name || '') && e.position.distanceTo(bot.entity.position) < 6);

// Puts the boat on the water, rides it straight until land or the target, and takes the boat back.
async function sail(x, z, me) {
  const self = bot;
  const at = bot.entity.position;
  const spots = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 5, count: 60 })
    .filter((p) => bot.blockAt(p.offset(0, 1, 0))?.name.endsWith('air')).sort((a, c) => Math.hypot(a.x - x, a.z - z) - Math.hypot(c.x - x, c.z - z))
    .filter((p) => p.distanceTo(at) < 4);
  if (!spots.length) throw new Error('sem água ao alcance para o barco');
  await bot.equip(boatItem(), 'hand');
  await bot.lookAt(spots[0].offset(0.5, 0.9, 0.5), true);
  await sleep(100);
  bot.activateItem();
  for (let i = 0; i < 15 && !boatNear(); i++) await sleep(100);
  const boat = boatNear();
  if (!boat) throw new Error('o barco não ficou na água');
  await bot.activateEntityAt(boat, boat.position.offset(0, 0.3, 0));
  for (let i = 0; i < 15 && !bot.vehicle; i++) await sleep(100);
  if (!bot.vehicle) { bot.mount(boat); await sleep(600); }
  let sailed = 0;
  if (bot.vehicle) {
    const p = boat.position.clone();
    const level = waterTop(p.x, p.z, p.y);
    bot.physicsEnabled = false;
    try {
      while (ready && self.vehicle) {
        check(me);
        const d = Math.hypot(x - p.x, z - p.z);
        const ux = (x - p.x) / d;
        const uz = (z - p.z) / d;
        if (d < 1 || waterTop(p.x + ux * 1.6, p.z + uz * 1.6, p.y) !== level) break;
        p.x += ux * 0.36;
        p.z += uz * 0.36;
        sailed += 0.36;
        self._client.write('steer_boat', { leftPaddle: true, rightPaddle: true });
        self._client.write('vehicle_move', { x: p.x, y: p.y, z: p.z, yaw: (Math.atan2(-ux, uz) * 180) / Math.PI, pitch: 0, onGround: false });
        boat.position.set(p.x, p.y, p.z);
        self.entity.position.set(p.x, p.y, p.z);
        await sleep(50);
      }
      self._client.write('steer_boat', { leftPaddle: false, rightPaddle: false });
      bot.dismount();
      await sleep(500);
      self._client.write('player_input', { inputs: { forward: false, backward: false, left: false, right: false, jump: false, shift: false, sprint: false } });
      await sleep(300);
    } finally { self.physicsEnabled = true; }
  }
  for (let i = 0; i < 15 && boat.isValid; i++) { await bot.lookAt(boat.position.offset(0, 0.3, 0), true); bot.attack(boat); await sleep(250); }
  await pickUp(6, me);
  return sailed;
}

async function breathe() {
  const until = Date.now() + 15000;
  while (ready && (headUnder() || bot.oxygenLevel < 18) && Date.now() < until) { bot.setControlState('jump', wet(bot.entity.position)); await sleep(100); }
  if (bot) bot.setControlState('jump', false);
}

async function ashore(me) {
  const dry = (p) => { const b = bot.blockAt(p); return b && b.boundingBox === 'empty' && !wet(p) && b.name !== 'lava'; };
  const at = bot.entity.position;
  const top = waterTop(at.x, at.z, at.y) ?? at.y;
  const bank = bot.findBlocks({ matching: (b) => b.boundingBox === 'block', maxDistance: 48, count: 20000 })
    .filter((p) => p.y >= top - 1 && p.y <= top + 1 && dry(p.offset(0, 1, 0)) && dry(p.offset(0, 2, 0))).sort((a, c) => a.distanceTo(at) - c.distanceTo(at))[0];
  if (bank) await swim(bank.x + 0.5, bank.z + 0.5, me, 40000);
}

let floating = false;
let swimming = false;
setInterval(() => {
  if (!ready || swimming || sinking || bot.vehicle || bot.pathfinder.goal || (job && !job.done && /andar|dormir|cama|buraco|escada/.test(job.name))) { floating = false; return; }
  const inWater = wet(bot.entity.position) || headUnder();
  if (inWater) { floating = true; bot.setControlState('jump', true); } else if (floating) { floating = false; bot.setControlState('jump', false); }
  if (inWater && !(job && !job.done) && !bot.isSleeping) {
    swimming = true;
    ashore().catch(() => {}).finally(() => { swimming = false; });
  }
}, 250);

async function strike(target, ms, me, last = false) {
  fighting++;
  try { return await blows(target, ms, me, last); } finally { fighting--; if (target.isValid) { target.spared = Date.now() + 15000; target.missed = (target.missed || 0) + 1; } }
}

async function blows(target, ms, me, last) {
  const rank = (i) => ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'].findIndex((m) => i.name.startsWith(m)) + (/_sword$/.test(i.name) ? 0.5 : 0);
  const weapon = bot.inventory.items().filter((i) => /_(sword|axe)$/.test(i.name)).sort((a, c) => rank(c) - rank(a))[0];
  if (weapon) await bot.equip(weapon, 'hand');
  // The shield goes up between blows, while the enemy is close; walking with it up would be a crawl.
  const spare = bot.inventory.items().find((i) => i.name === 'shield');
  if (spare && bot.inventory.slots[45]?.name !== 'shield') await bot.equip(spare, 'off-hand').catch(() => {});
  const shield = bot.inventory.slots[45]?.name === 'shield';
  const until = Date.now() + ms;
  bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
  try {
    while (target.isValid && ready && Date.now() < until) {
      if (guarding && creeperNear(6.5)) break;
      if (dodging && !guarding) { await dodging; if (weapon) await bot.equip(weapon, 'hand'); bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true); }
      if (me) check(me);
      if (bot.health <= HURT && !last) break;
      if (target.sparring && lifeOf(target) <= HURT) break;
      if (target.position.distanceTo(bot.entity.position) < 3.3) { 
        if (weapon && bot.heldItem?.type !== weapon.type) await bot.equip(weapon, 'hand').catch(() => {});  // digging her way to it left the pickaxe in her hand
        await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true);
        if (shield) { bot.deactivateItem(); await sleep(50); }
        bot.attack(target);
        if (shield) { await sleep(50); bot.activateItem(true); }
        await sleep(600);
        continue;
      }
      if (shield) bot.deactivateItem();
      // Knocked back two blocks it is out of reach, and still too near for the goal to notice that it moved: she stood there and was shot.
      if (!bot.pathfinder.isMoving()) bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
      await sleep(150);
    }
  } finally { if (bot) { bot.pathfinder.setGoal(null); if (shield) bot.deactivateItem(); } }
  return !target.isValid;
}

const reach = (p) => bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5));

// Can she touch cell `p` from there: at arm's length and with nothing solid in between (air, grass and crops do not count).
const fullCube = (b) => !!b && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1';
const openFaces = (p) => FACES.filter((f) => !fullCube(bot.blockAt(p.plus(f))));  // what is covered is never seen: cheap, and settles most cases
const ON_FACE = [[0, 0], [0.4, 0.4], [-0.4, 0.4], [0.4, -0.4], [-0.4, -0.4]];
function touches(p, eye = bot.entity.position.offset(0, 1.62, 0), open = openFaces(p)) {
  const c = p.offset(0.5, 0.5, 0.5);
  if (eye.distanceTo(c) > 5.2) return false;
  if (eye.floored().equals(p)) return true;
  return open.some((f) => {
    if ((eye.x - c.x) * f.x + (eye.y - c.y) * f.y + (eye.z - c.z) * f.z <= 0.5) return false;  // that face looks the other way
    return ON_FACE.some(([a, b]) => {
      const q = c.offset(f.x * 0.49 + (f.x ? 0 : a), f.y * 0.49 + (f.y ? 0 : f.x ? a : b), f.z * 0.49 + (f.z ? 0 : b));
      const d = eye.distanceTo(q);
      if (d > 4.5) return false;
      const hit = bot.world.raycast(eye, q.minus(eye).normalize(), d - 0.02);
      return !hit || hit.position.equals(p);
    });
  });
}
class GoalTouch extends goals.Goal {
  constructor(p) { super(); this.p = p; this.open = openFaces(p); }
  heuristic(n) { return Math.max(0, Math.hypot(n.x - this.p.x, n.y - this.p.y, n.z - this.p.z) - 4); }
  isEnd(n) {
    const { p } = this;
    if (n.x === p.x && n.z === p.z && (n.y === p.y || n.y + 1 === p.y)) return false;
    return touches(p, new Vec3(n.x + 0.5, n.y + 1.62, n.z + 0.5), this.open);
  }
}

async function near(p) {
  if (touches(p)) return;
  try { await walk(new GoalTouch(p)); } catch (e) { if (!touches(p)) throw /no path|timeout/i.test(e.message) ? new Error(`não chego a um lugar com visão livre de ${key(p)}`) : e; }
  // It was in reach from halfway down a ladder and she slid on: again from where she stands now, then from right beside it.
  for (const goal of [new GoalTouch(p), new goals.GoalNear(p.x, p.y, p.z, 1)]) if (!touches(p)) await walk(goal, 8000).catch((e) => { if (!/no path|timeout/i.test(e.message)) throw e; });
  if (!touches(p)) throw new Error('fora de alcance');
}

// Has a free side: `collect` looks only for these, since a drop inside solid ground cannot be picked up.
const exposed = (p) => FACES.some((f) => { const b = bot.blockAt(p.plus(f)); return b && b.boundingBox !== 'block'; });

// What to dig for when someone names the drop instead of the block.
function sources(name) {
  const names = { dirt: ['dirt', 'grass_block'], cobblestone: ['stone', 'cobblestone'], cobbled_deepslate: ['deepslate'] }[name] || [name];
  if (/_ore$/.test(name) && !/^deepslate_/.test(name)) names.push(`deepslate_${name}`);
  return names.map((n) => bot.registry.blocksByName[n]).filter(Boolean).map((t) => t.id);
}

// Is this the block she stands on? Never dug: she steps off first, or leaves it.
const underfoot = (p) => { const at = bot.entity.position; return p.y === Math.floor(at.y - 0.1) && Math.abs(at.x - p.x - 0.5) < 0.8 && Math.abs(at.z - p.z - 0.5) < 0.8; };

async function dig(block, again = false) {
  await upkeep();
  await near(block.position);
  if (underfoot(block.position) && !mine.scaffold.includes(spot(block.position))) {
    const p = block.position;
    await walk(new goals.GoalInvert(new goals.GoalNear(p.x, p.y + 1, p.z, 1)), 6000).catch(() => {});
    if (underfoot(p)) throw new Error('nunca cavo reto para baixo: não tenho para onde sair de cima desse bloco (use stairs_down)');
    await near(p);
  }
  const tool = bot.pathfinder.bestHarvestTool(block);
  if (tool) await bot.equip(tool, 'hand'); else bareHand();
  if (block.harvestTools && !block.harvestTools[tool?.type]) {
    const good = Object.keys(block.harvestTools).map((id) => bot.registry.items[id]?.name).filter((n) => n && !n.startsWith('golden'));
    throw new Error(`sem a ferramenta certa ${block.name} quebra e não dropa nada: precisa de ${good[0]} ou melhor (use gear)`);
  }
  try { await bot.dig(block, true); } catch (e) {
    if (!dodging) throw e;
    await dodging;
    if (again) throw e;
    return dig(bot.blockAt(block.position), true);
  }
  disown(block.position);
}

const FACES = [[0, -1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0], [0, 1, 0]].map((f) => new Vec3(...f));

const SIDES = { down: new Vec3(0, -1, 0), up: new Vec3(0, 1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), west: new Vec3(-1, 0, 0), east: new Vec3(1, 0, 0) };

async function place(name, p, against) {
  if (!/torch$|_carpet$|_pressure_plate$|_door$/.test(name) && blocksDoor(p)) throw new Error('isso taparia a porta de casa');
  const under = /ladder$/.test(name) && bot.blockAt(p.offset(0, -1, 0));
  const same = under && under.name === 'ladder' && SIDEWAYS.find((f) => { const k = FACING[under.getProperties().facing]; return f.x === -k[0] && f.z === -k[1]; });  // the rungs of one ladder hang on one wall
  const side = (against ? [SIDES[against]] : /ladder$/.test(name) ? [...(same ? [same] : []), ...SIDEWAYS] : FACES).find((f) => { const b = bot.blockAt(p.plus(f)); return b && b.boundingBox === 'block'; });
  if (!side) return false;  // nothing to place against yet
  await upkeep();
  await near(p);
  const feet = bot.entity.position.floored();
  if (p.x === feet.x && p.z === feet.z && (p.y === feet.y || p.y === feet.y + 1)) {
    await walk(new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, 1)));
    await near(p, 2);
  }
  const item = itemNamed(name);
  if (!item) throw new Error(`acabou ${name}`);
  const id = idOf(item);
  await bot.equip(item, 'hand');
  placing = true;
  if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  const onto = bot.blockAt(p.plus(side));
  const opens = mine.machines[spot(onto.position)] || /chest|barrel|shulker|_table$|furnace|smoker|door$|_gate$|button|lever|hopper|dispenser|dropper|crafter|anvil|_bed$|note_block|jukebox|beacon|brewing|loom|grindstone|stonecutter|lectern/.test(onto.name);
  try { if (opens) { bot.setControlState('sneak', true); await sleep(100); } await bot.placeBlock(bot.blockAt(p.plus(side)), side.scaled(-1)); } finally { placing = false; if (bot) bot.setControlState('sneak', false); }
  own(bot.blockAt(p));
  if (id !== item.name && item.name !== 'player_head') { mine.machines[spot(p)] = id; save(); }
  return true;
}

const SIDEWAYS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

// ---- blueprints: a drawing, layer by layer from the bottom, one letter a block ----
const HANGS = /_door$|torch$|ladder$|lantern$|_button$|_carpet$|flower_pot$|_sapling$|_pressure_plate$/;  // goes on last
const wallless = (name) => String(name).replace('wall_torch', 'torch');

function readDesign({ x, y, z, layers, legend }) {
  const o = new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z));
  if (![o.x, o.y, o.z].every(Number.isFinite)) throw new Error('diga x, y e z do canto (menor x, y e z) da planta');
  if (!Array.isArray(layers) || !layers.length || layers.length > 20) throw new Error('layers: de 1 a 20 andares, cada um uma lista de linhas');
  const names = {};
  for (const { letter, block } of Array.isArray(legend) ? legend : []) {
    const [c, item] = [String(letter), block];
    const name = plain(item);
    if ([...c].length !== 1 || c === '.' || c === ' ') throw new Error('legend: uma letra para cada bloco; "." e espaço já têm sentido');
    if (!/^mini_/.test(name) && (!bot.registry.blocksByName[name] || !bot.registry.itemsByName[name])) throw new Error(`${name} não é um bloco`);
    if (/_bed$/.test(name) || UNSAFE.test(name)) throw new Error(/_bed$/.test(name) ? 'cama não vai na planta: use home_bed depois' : `não posso colocar ${name}`);
    names[c] = name;
  }
  const out = [];
  layers.forEach((rows, dy) => {
    if (!Array.isArray(rows)) throw new Error('cada andar é uma lista de linhas de texto');
    rows.forEach((row, dz) => [...String(row)].forEach((c, dx) => {
      if (dx > 23 || dz > 23) throw new Error('no máximo 24x24');
      if (c === '.') return;
      if (c !== ' ' && !names[c]) throw new Error(`a letra ${c} não está na legend`);
      const want = names[c] || null;
      const under = out.find((k) => k.p.x === o.x + dx && k.p.z === o.z + dz && k.p.y === o.y + dy - 1);
      if (want && /_door$/.test(want) && under && under.want === want) { out.push({ p: o.offset(dx, dy, dz), want, half: true }); return; }
      out.push({ p: o.offset(dx, dy, dz), want });
    }));
  });
  if (out.length > 1500) throw new Error('planta grande demais: até 1500 posições');
  return out;
}

const fits = ({ p, want }) => { const b = bot.blockAt(p); return want ? !!b && (/^mini_/.test(want) ? /^player_(wall_)?head$/.test(b.name) : wallless(b.name) === want) : empty(b); };

async function buildDesign(design, me) {
  const all = readDesign(design);
  const o = all[0].p;
  if (Math.hypot(o.x - bot.entity.position.x, o.z - bot.entity.position.z) > 24) await travel(o.x, o.y, o.z, me);
  const wrong = all.filter((k) => !fits(k));
  const need = {};
  for (const k of wrong) if (k.want && !k.half) need[k.want] = (need[k.want] || 0) + 1;
  const lent = await lend(Object.keys(need));
  if (bot.game.gameMode !== 'creative') {
    if (Object.entries(need).some(([n, c]) => count(n) < c)) { await bring(need, me); if (Math.hypot(o.x - bot.entity.position.x, o.z - bot.entity.position.z) > 24) await travel(o.x, o.y, o.z, me); }
    const missing = Object.entries(need).filter(([n, c]) => count(n) < c).map(([n, c]) => `${c - count(n)} ${n}`);
    if (missing.length) throw new Error(`não comecei: faltam ${missing.join(', ')}. Junte tudo e chame de novo sem layers, que eu lembro a planta`);
  }
  try {
    const r = await raise(all, wrong, o, me);
    const air = r.finished && overAir(all);
    return air?.length ? { ...r, floating: air, note: 'está flutuando: ponha colunas de tronco ou pedra nesses cantos, de from para baixo, até o chão (build)' } : r;
  } finally { await unlend(lent); }
}

// In creative the material appears for one work only.
async function lend(names) {
  const lent = [];
  if (bot.game.gameMode !== 'creative') return lent;
  for (const n of names.filter((x) => !count(x))) {
    const slot = bot.inventory.firstEmptyInventorySlot();
    if (slot === null) throw new Error('sem espaço no inventário para os materiais');
    await bot.creative.setInventorySlot(slot, new (require('prismarine-item')(bot.registry))(bot.registry.itemsByName[n].id, 1));
    lent.push(n);
  }
  return lent;
}
async function unlend(lent) {
  for (const n of lent) for (const i of bot ? bot.inventory.items().filter((x) => x.name === n) : []) await bot.creative.setInventorySlot(i.slot, null).catch(() => {});
}

// Off a finished roof there is no path: home by command, or a jump she can take.
async function comeDown(me, o) {
  const y = bot.entity.position.y;
  if (y <= o.y + 4) return;  // the roof of one storey is already too high to step off
  if (mine.homes.casa) { await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me)); if (bot.entity.position.y <= o.y + 4 || bot.entity.position.distanceTo(o) > 30) return; }
  if (bot.health < 14 || !steps_) return;
  const was = steps_.maxDropDown;
  steps_.maxDropDown = Math.min(13, Math.floor(bot.health) - 5);
  try { await walk(new goals.GoalNearXZ(o.x - 3, o.z - 3, 2), 20000); } catch (e) { check(me); } finally { if (steps_) steps_.maxDropDown = was; }
}

async function raise(all, wrong, o, me, good = fits) {
  let why = '';
  const clear = wrong.filter(({ p }) => !empty(bot.blockAt(p))).sort((a, b) => b.p.y - a.p.y);
  for (const { p } of clear) {
    check(me);
    me.progress = 'limpando o lugar';
    const b = bot.blockAt(p);
    if (empty(b)) continue;
    try { await dig(b); } catch (e) { check(me); why = e.message; }
  }
  const total = wrong.length;
  // Bottom up, and what hangs on something else after the walls; the last rounds take what had no neighbour yet.
  // Within a level, always the nearest one, so she works her way across instead of walking to and fro.
  const level = (k) => k.p.y + (HANGS.test(k.want) ? 1.5 : 0);  // what hangs right after its wall, before a roof closes over it
  const mineToo = (p) => mine.scaffold.includes(spot(p));
  for (let round = 0; round < 4; round++) {
    let left = all.filter((k) => k.want && !k.half && !good(k));
    if (!left.length) break;
    let moved = false;
    let was = null;
    const missed = new Map();
    const held = (x) => FACES.some((f) => bot.blockAt(x.p.plus(f))?.boundingBox === 'block');
    // A miss is tried again before the next level goes over it: what gets roofed in cannot be reached any more.
    const again = (x) => { const n = (missed.get(x) || 0) + 1; missed.set(x, n); if (n < 3) left.push(x); };
    while (left.length) {
      check(me);
      const low = Math.min(...left.map(level));
      const here = left.filter((x) => level(x) === low);
      if (low !== was) {  // a floor or roof over her head: up there once, and she works on top of it
        was = low;
        const up = here.filter((x) => bot.blockAt(x.p.offset(0, -1, 0))?.boundingBox === 'block').sort((x, y) => x.p.distanceTo(bot.entity.position) - y.p.distanceTo(bot.entity.position))[0];
        if (low < bot.entity.position.y - 4) await comeDown(me, o);
        if (Number.isInteger(low) && low > bot.entity.position.y + 2.5 && up) await walk(new goals.GoalBlock(up.p.x, up.p.y, up.p.z), 20000).catch(() => check(me));
      }
      const at = bot.entity.position;
      const on = at.floored();
      const far = (x) => x.p.distanceTo(at) + (x.p.x === on.x && x.p.z === on.z && (x.p.y === on.y || x.p.y === on.y + 1) ? 100 : 0) + (held(x) ? 0 : 200) + 30 * (missed.get(x) || 0);  // where she stands, last; and what has nothing to lean on yet
      const k = here.sort((x, y) => far(x) - far(y))[0];
      left = left.filter((x) => x !== k);
      me.progress = `${total - all.filter((x) => !fits(x)).length}/${total}`;
      try {
        if (mineToo(k.p)) await dig(bot.blockAt(k.p));  // a dirt step of hers where a block goes
        if (empty(bot.blockAt(k.p)) && await place(k.want, k.p)) moved = true;
        if (empty(bot.blockAt(k.p))) again(k);
      } catch (e) { check(me); why = e.message; again(k); if (process.env.DEBUG) send({ event: 'raise', at: key(k.p), from: key(short(bot.entity.position)), error: why }); }
    }
    if (!moved) break;
  }
  if (bot.entity.position.y > o.y + 4) await comeDown(me, o);
  // Her dirt steps go away, from the top; walking to them can leave a new one, so it looks again.
  me.progress = 'tirando os degraus de terra';
  for (let i = 0; i < 4; i++) {
    const steps = mine.scaffold.filter((s) => s.startsWith(`${plain(bot.game.dimension)}:`)).map((s) => new Vec3(...s.split(':')[1].split(',').map(Number)))
      .filter((p) => p.distanceTo(o) < 40 && owns(bot.blockAt(p)) && !all.some((k) => k.want && k.p.equals(p))).sort((x, y) => y.y - x.y);
    if (!steps.length) break;
    let gone = 0;
    for (const p of steps) { check(me); try { if (owns(bot.blockAt(p))) { await dig(bot.blockAt(p)); gone++; } } catch (e) { check(me); why = e.message; } }
    if (!gone) break;
  }
  await pickUp(8, me);
  mine.scaffold = mine.scaffold.filter((s) => !all.some((k) => k.want && s === spot(k.p)));
  const off = all.filter((k) => !good(k));
  return off.length ? { finished: false, wrong: off.length, ...(why ? { problem: why } : {}), list: off.slice(0, 12).map((k) => ({ ...short(k.p), want: k.want || 'vazio', is: (bot.blockAt(k.p) || {}).name })), note: 'chame build_plan de novo sem layers para continuar' }
    : ((good === fits && (mine.design.done = true)), save(), { finished: true, note: 'tudo igual à planta' });
}

// Two free floor cells in a row for a bed, and where to stand to place it.
function bedSpots() {
  const c = bot.entity.position.floored();
  const free = (p) => { const b = bot.blockAt(p); const g = bot.blockAt(p.offset(0, -1, 0)); return b && g && b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'lava' && g.boundingBox === 'block' && bot.blockAt(p.offset(0, 1, 0)).boundingBox === 'empty'; };
  const spots = [];
  for (let y = -1; y <= 1; y++) for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++)
    for (const d of SIDEWAYS) {
      const foot = c.offset(x, y, z);
      if (!free(foot) || !free(foot.plus(d))) continue;
      // The bed points where she looks, so she can stand beside it too: a room of 2x2 is enough.
      for (const s of SIDEWAYS) if (!s.equals(d) && free(foot.plus(s))) spots.push({ stand: foot.plus(s), foot, d });
    }
  return spots.sort((a, b) => a.stand.distanceTo(c) - b.stand.distanceTo(c));
}

async function layBed() {
  const spots = bedSpots();
  if (!spots.length) throw new Error('sem lugar para a cama aqui: preciso de 2 blocos livres em linha no chão e mais 1 do lado para eu ficar');
  let why;
  for (const { stand, foot, d } of spots.slice(0, 3)) {  // the server refuses one now and then
    placing = true;
    try {
      await walk(new goals.GoalBlock(stand.x, stand.y, stand.z));
      await bot.equip(bot.inventory.items().find((i) => /_bed$/.test(i.name)), 'hand');
      await bot.look(Math.atan2(-d.x, -d.z), -0.6, true);
      await sleep(150);
      await bot._placeBlockWithOptions(bot.blockAt(foot.offset(0, -1, 0)), new Vec3(0, 1, 0), { swingArm: 'right', forceLook: 'ignore' });
      own(bot.blockAt(foot));
      return foot;
    } catch (e) { why = e; if (!ready) throw e; } finally { placing = false; }
  }
  throw why;
}

async function lie(p, me) {
  let why = '';
  for (let i = 0; i < 5; i++) {
    check(me);
    try { await bot.sleep(bot.blockAt(p)); why = ''; break; } catch (e) {
      why = e.message;
      if (/monster/.test(why)) await ops.fight(null, me);
      if (/far|click/.test(why) || /monster/.test(why)) await walk(new goals.GoalNear(p.x, p.y, p.z, 1)).catch(() => {});
      await sleep(2000);
    }
  }
  if (why) throw new Error(`não consegui dormir: ${why}`);
  try { while (bot && bot.isSleeping) { check(me); await sleep(500); } } finally { if (bot && bot.isSleeping) await bot.wake().catch(() => {}); }
}

function cells(boxes, most = MAX_BLOCKS) {
  const out = [];
  const seen = new Set();
  for (const b of (Array.isArray(boxes) ? boxes : [boxes]).slice(0, most)) {
    const v = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map((k) => Math.floor(Number(b[k] ?? b[k.replace('2', '1')])));
    if (v.some((n) => !Number.isFinite(n))) throw new Error('caixa inválida: use x1,y1,z1,x2,y2,z2');
    const size = [0, 1, 2].map((i) => Math.abs(v[i] - v[i + 3]) + 1);
    if (out.length + size[0] * size[1] * size[2] > most) throw new Error(`no máximo ${most} posições por vez`);
    for (let y = Math.min(v[1], v[4]); y <= Math.max(v[1], v[4]); y++)
      for (let x = Math.min(v[0], v[3]); x <= Math.max(v[0], v[3]); x++)
        for (let z = Math.min(v[2], v[5]); z <= Math.max(v[2], v[5]); z++) {
          const p = new Vec3(x, y, z);
          if (!seen.has(key(p))) { seen.add(key(p)); out.push(p); }
        }
  }
  if (out.some((p) => p.distanceTo(bot.entity.position) > RANGE)) throw new Error(`longe demais: até ${RANGE} blocos de você`);
  return out;
}

// Walks over the items on the ground until they are really gone; one still falling or missed gets another try.
async function pickUp(radius, me) {
  // No dirt steps for a drop: what lies up in the leaves comes down by itself or stays there.
  const had = steps_ && steps_.scafoldingBlocks;
  if (had) steps_.scafoldingBlocks = [];
  const rules = steps_;
  try { return await pickDrops(radius, me); } finally { if (had) rules.scafoldingBlocks = had; }
}

async function pickDrops(radius, me) {
  let n = 0;
  await sleep(400);
  for (let i = 0; i < 40; i++) {
    check(me);
    const at = bot.entity.position;
    const drop = Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(at) <= radius && e.position.y < at.y + 3 && (e.tries || 0) < 3)
      .sort((a, c) => (a.tries || 0) - (c.tries || 0) || a.position.distanceTo(at) - c.position.distanceTo(at))[0];
    if (!drop) break;
    drop.tries = (drop.tries || 0) + 1;
    try {
      if (wet(drop.position) || wet(bot.entity.position)) await swim(drop.position.x, drop.position.z, me, 8000);
      else await walk(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, drop.tries === 1 ? 0.5 : 1), 8000);
      for (let w = 0; w < 5 && drop.isValid; w++) await sleep(100);
      if (drop.isValid && drop.position.distanceTo(bot.entity.position) < 2.5) {  // next to it: the last step by hand
        await bot.lookAt(drop.position, true);
        bot.setControlState('forward', true);
        await sleep(350);
        bot.setControlState('forward', false);
      }
    } catch (e) { check(me); }
    if (!drop.isValid) n++;
  }
  return n;
}

const left = (radius) => Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(bot.entity.position) <= radius).length;

// A job runs one at a time. A short one answers the tool call; a long one goes on and reports with a "job" event.
// Inside a script (script = its job) an action is just a step of that job.
async function run(name, fn, script, limit = JOB_LIMIT, why = true, auto = false) {
  if (script) { check(script); return fn(script); }
  if (fetching()) throw new Error(busyWith());
  if (job && !job.done && job.name === name && /^(lutar|colher|dormir)$/.test(name)) return { ok: true, running: true, progress: job.progress, note: 'já está fazendo isso' };
  if (job && !job.done) await halt(why);
  const me = job = { name, started: Date.now(), cancelled: false, done: false, progress: '', limit, auto };
  const end = fn(me).then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: e.message, progress: me.progress }))
    .then(async (r) => { await tidy(me); me.done = true; return r; });
  me.end = end;
  const first = await Promise.race([end, sleep(JOB_WAIT)]);
  if (first) return first;
  end.then((r) => { if (!me.told) send({ event: 'job', name, result: r }); });
  return { ok: true, running: true, progress: me.progress, note: 'continua fazendo. Qualquer outra ação ou script interrompe. Para ver o fim agora use wait; senão termine a resposta, que o aviso chega quando acabar' };
}

// The same with the ones a few blocks away: she walks to them.
async function sweep(me, r = 9) {
  const near_ = () => mine.scaffold.filter((s) => s.startsWith(`${plain(bot.game.dimension)}:`)).map((s) => new Vec3(...s.split(':')[1].split(',').map(Number))).filter((p) => p.distanceTo(bot.entity.position) < r && owns(bot.blockAt(p))).sort((a, b) => b.y - a.y);
  for (let i = 0, was = Infinity; i < 3; i++) {
    const list = near_();
    if (!list.length || list.length >= was) return;
    was = list.length;
    for (const p of list) { check(me); if (owns(bot.blockAt(p))) await dig(bot.blockAt(p)).catch(() => check(me)); }
  }
}

// Takes back the dirt she stepped or bridged on, whatever is within reach when an action ends.
async function tidy(me) {
  if (!ready || me.cancelled || !mine.scaffold.length) return;
  for (const s of [...mine.scaffold]) {
    if (me.cancelled || !ready) return;
    const [dim, xyz] = s.split(':');
    const p = new Vec3(...xyz.split(',').map(Number));
    if (dim !== plain(bot.game.dimension) || !touches(p)) continue;
    const b = bot.blockAt(p);
    if (!owns(b)) { mine.scaffold = mine.scaffold.filter((x) => x !== s); save(); continue; }
    const at = bot.entity.position;
    if (p.y < at.y && Math.abs(p.x + 0.5 - at.x) < 1.5 && Math.abs(p.z + 0.5 - at.z) < 1.5) continue;  // she stands on it, or lands on it from a jump
    try { await bot.dig(b, true); disown(p); } catch (e) { /* next time */ }
  }
}

// An action cut short by another may never tell its end: the body itself says when it has nothing under way.
let idleSince = 0;
let idleTold = false;
setInterval(() => {
  if (!ready || (job && !job.done) || fetching()) { idleSince = 0; idleTold = false; return; }
  idleSince = idleSince || Date.now();
  if (idleTold || Date.now() - idleSince < 10000) return;
  idleTold = true;
  send({ event: 'idle' });
}, 2000);

async function halt(why = true) {
  const old = job;
  if (old && !old.done) old.cancelled = why;
  if (bot) {
    bot.pathfinder.setGoal(null);
    try { bot.stopDigging(); } catch (e) { /* was not digging */ }
    bot.clearControlStates();
  }
  for (let i = 0; old && !old.done && i < 30; i++) await sleep(100);
}

function describeNearby(radius) {
  const me = bot.entity.position;
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.position && e.position.distanceTo(me) <= radius)
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me)).slice(0, 25).map((e) => {
      const out = { what: e.type === 'player' ? 'player' : plain(e.name), distance: Math.round(e.position.distanceTo(me)), direction: direction(me, e.position), ...short(e.position) };
      if (e.type === 'player') {
        out.name = plain(e.username);
        const b = bot.blockAtEntityCursor(e, 32);
        if (b) out.looking_at = { block: b.name, ...short(b.position) };
      } else if (hostile(e)) out.hostile = true;
      if (e.name === 'item') { try { const d = e.getDroppedItem(); out.item = idOf(d); out.count = d.count; } catch (x) { /* unknown yet */ } }
      return out;
    });
}

setInterval(() => {
  if (ready && !(job && !job.done) && !bot.pathfinder.goal && !bot.isSleeping) upkeep();
}, 1000);

// What she placed and is no longer there (broken, blown up, felled) stops being hers.
setInterval(() => {
  if (!ready) return;
  let gone = 0;
  const dim = plain(bot.game.dimension);
  for (const [s, name] of Object.entries(mine.placed)) {
    if (!s.startsWith(`${dim}:`)) continue;
    const b = bot.blockAt(new Vec3(...s.split(':')[1].split(',').map(Number)));
    if (b && b.name !== name) { delete mine.placed[s]; delete mine.machines[s]; mine.scaffold = mine.scaffold.filter((x) => x !== s); gone++; }
  }
  if (mine.bed) {
    const b = bot.blockAt(new Vec3(mine.bed.x, mine.bed.y, mine.bed.z));
    if (b && !/_bed$/.test(b.name)) { mine.bed = null; gone++; }
  }
  if (gone) save();
}, 20000);

const ANIMALS = new Set(['cow', 'pig', 'chicken', 'sheep', 'rabbit', 'mooshroom', 'cod', 'salmon']);
const CROPS = { wheat: ['wheat_seeds', 7], carrots: ['carrot', 7], potatoes: ['potato', 7], beetroots: ['beetroot_seeds', 3] };
const FUEL = { coal: 8, charcoal: 8, coal_block: 80, blaze_rod: 12, dried_kelp_block: 20 };

// Her chest, and not half of a double chest whose other half is someone else's.
function myContainer(p, names) {
  const at = new Vec3(Math.floor(+p.x), Math.floor(+p.y), Math.floor(+p.z));
  const b = bot.blockAt(at);
  if (!b || !names.test(b.name)) throw new Error(`não tem isso em ${key(at)}`);
  return b;
}

const hostile = (e) => e.type === 'hostile' || e.kind === 'Hostile mobs' || angryAt(e);

// ---- players: whoever hits her is hit back until 20 s after his last blow. With the other AI it stops before either one dies ----
const PEER = process.env.PEER || '';
const grudges = {};
const truce = {};
const lifeOf = (e) => Number(e.health ?? e.metadata?.[9] ?? 20);
const mortal = (e) => e.type === 'player' && bot.players[e.username]?.gamemode === 0;
const spent = (e) => e.username === PEER && (lifeOf(e) <= HURT || bot.health <= HURT);
function angryAt(e) { return e.type === 'player' && e !== bot.entity && grudges[e.username] > Date.now() && mortal(e) && !spent(e); }
function defend(me) {
  const told = {};
  me.on('entityHurt', (e, by) => {
    if (e === me.entity && by && by !== e && by.type !== 'player' && bot === me) {
      by.struck = Date.now() + 20000;
      if ((by.missed || 0) < 3) by.spared = 0;  // out of reach three times over: not worth standing in its aim
    }
    if (e !== me.entity || !by || by.type !== 'player' || by === me.entity || bot !== me) return;
    const who = by.username;
    if (truce[who] > Date.now()) return;
    if (spent(by)) { truce[who] = Date.now() + 120000; delete grudges[who]; return; }
    grudges[who] = Date.now() + 20000;
    by.spared = 0;
    if (who !== PEER && !(told[who] > Date.now() - 180000)) { told[who] = Date.now(); send({ event: 'hit_by', name: who }); }
  });
}

// ---- her horse: tamed by sitting on it until it gives in, saddled, ridden where a horse fits, and tied to a fence when she gets off ----
const STEED = /^(horse|donkey|mule)$/;
const isTame = (e) => !!(Number(e.metadata?.[17]) & 2);
const myHorse = () => mine.horse && Object.values(bot.entities).find((e) => e.uuid === mine.horse.id);
const knots = (p, r = 2) => Object.values(bot.entities).filter((e) => e.name === 'leash_knot' && e.position.distanceTo(p) < r);
const seenAt = (e) => { Object.assign(mine.horse, short(e.position), { dimension: plain(bot.game.dimension) }); save(); };
async function reachHorse(e, me) {
  for (let i = 0; i < 5 && e.isValid && e.position.distanceTo(bot.entity.position) > 3; i++) { check(me); await walk(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), 20000); }
  if (!e.isValid || e.position.distanceTo(bot.entity.position) > 4) throw new Error('não alcancei o cavalo');
}
const touchHorse = (e) => bot.activateEntityAt(e, e.position.offset(0, 1, 0));
async function emptyHand() {
  if (!bot.heldItem) return;
  const free = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((k) => !bot.inventory.slots[36 + k]);
  if (free !== undefined) bot.setQuickBarSlot(free); else await bot.unequip('hand');
  await sleep(100);
}
async function mountHorse(e, me) {
  await reachHorse(e, me);
  await emptyHand();
  bot.clearControlStates();
  await touchHorse(e);
  for (let i = 0; i < 15 && !bot.vehicle; i++) await sleep(100);
  if (!bot.vehicle) throw new Error('não consegui montar');
  bot.physicsEnabled = false;
}
async function getOff() {
  if (!bot) return;
  if (bot.vehicle) {
    bot._client.write('player_input', { inputs: { forward: false, backward: false, left: false, right: false, jump: false, shift: true, sprint: false } });
    for (let i = 0; i < 15 && bot.vehicle; i++) await sleep(100);
    bot._client.write('player_input', { inputs: { forward: false, backward: false, left: false, right: false, jump: false, shift: false, sprint: false } });
    await sleep(300);
  }
  bot.physicsEnabled = true;
}
async function tame(me) {
  const wild = () => Object.values(bot.entities).filter((e) => STEED.test(e.name || '') && !e.metadata?.[16] && !(mine.notMine || []).includes(e.uuid) && !nextDoor(e.position.floored(), 2) && !knots(e.position, 10).length && e.position.distanceTo(bot.entity.position) < 64).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
  const e = wild().find((k) => !isTame(k));  // a tame one belongs to somebody
  if (!e) throw new Error('nenhum cavalo selvagem à vista: eles ficam em planície e savana; explore até achar');
  for (let i = 0; i < 25 && !isTame(e); i++) {
    check(me);
    me.progress = `domando, tentativa ${i + 1}`;
    try {
      await mountHorse(e, me);
      for (let k = 0; k < 120 && bot.vehicle && !isTame(e); k++) { check(me); await sleep(100); }
    } finally { bot.physicsEnabled = true; }
    await sleep(300);
  }
  await getOff();
  if (!isTame(e)) throw new Error('ele não se deixou domar desta vez: tente de novo');
  mine.horse = { id: e.uuid, kind: e.name, saddled: false };
  seenAt(e);
  return e;
}
async function saddleUp(e, me) {
  if (mine.horse.saddled) return;
  await bring({ saddle: 1 }, me);
  if (!count('saddle')) { await bring({ leather: 3, iron_ingot: 1 }, me); await ops.craft({ item: 'saddle', count: 1 }, me).catch(() => { check(me); throw new Error('falta a sela: 3 leather (vaca) e 1 iron_ingot, ou uma achada em baú de estrutura'); }); }
  await reachHorse(e, me);
  await bot.equip(itemNamed('saddle'), 'hand');
  await touchHorse(e);
  for (let i = 0; i < 15 && count('saddle'); i++) await sleep(100);
  if (count('saddle')) throw new Error('a sela não entrou');
  mine.horse.saddled = true;
  save();
}
async function untie(e, me) {
  if (!mine.horse.tied) return;
  const p = new Vec3(...mine.horse.tied);
  const k = knots(p.offset(0.5, 0.5, 0.5))[0];
  if (k) { await near(p).catch(() => check(me)); await bot.lookAt(k.position, true); bot.attack(k); await sleep(700); await pickUp(6, me); }
  mine.horse.tied = null;
  save();
}
async function tie(e, me) {
  await bring({ lead: 1 }, me);
  if (!count('lead')) { await bring({ string: 5 }, me); await ops.craft({ item: 'lead', count: 1 }, me).catch(() => { check(me); throw new Error('falta a corda (lead): 5 string, de aranha ou teia'); }); }
  const isRail = (p) => /_fence$/.test(bot.blockAt(p)?.name || '');
  const inField = (p) => farmsHere().some((f) => inFarm(p, f));  // it would eat and trample by the farm
  let post = bot.findBlocks({ matching: (b) => /_fence$/.test(b.name), maxDistance: 20, count: 60 }).filter((p) => isRail(p) && !inField(p) && !nextDoor(p, 2)).sort((a, b) => a.distanceTo(e.position) - b.distanceTo(e.position))[0];
  if (!post) {
    let rail = bot.inventory.items().map((i) => i.name).find((n) => /_fence$/.test(n));
    if (!rail) { const w = planks() || 'oak_planks'; rail = w.replace('_planks', '_fence'); await bring({ [w]: 4, stick: 2 }, me); await ops.craft({ item: rail, count: 1 }, me); }
    const at = e.position.floored();
    const h = readHouse(at);
    for (let r = 2; r < 7 && !post; r++) for (const d of SIDEWAYS) {
      const g = groundAt(at.x + d.x * r, at.z + d.z * r, at.y);
      const p = g !== null && new Vec3(at.x + d.x * r, g + 1, at.z + d.z * r);
      if (p && !footprint(p, 2, h) && !(mine.path?.tiles || []).some(([x, , z]) => x === p.x && z === p.z) && await place(rail, p).catch(() => { check(me); return false; })) { post = p; break; }
    }
    if (!post) throw new Error('não achei onde pôr uma cerca para amarrar');
  }
  await reachHorse(e, me);
  await bot.equip(itemNamed('lead'), 'hand');
  const had = count('lead');
  await touchHorse(e);
  for (let i = 0; i < 10 && count('lead') === had; i++) await sleep(100);
  if (count('lead') === had) throw new Error('a corda não prendeu no cavalo');
  await near(post);
  await sleep(600);
  await emptyHand();
  await bot.activateBlock(bot.blockAt(post));
  for (let i = 0; i < 10 && !knots(post.offset(0.5, 0.5, 0.5)).length; i++) await sleep(100);
  if (!knots(post.offset(0.5, 0.5, 0.5)).length) throw new Error('o nó não ficou na cerca');
  mine.horse.tied = [post.x, post.y, post.z];
  seenAt(e);
  return short(post);
}
// Where a horse fits: ground no more than a step apart all around and three free above it.
async function rideRoute(from, to, me) {
  const memo = new Map();
  const ground = (x, z, y) => { const k = `${x},${z}`; if (!memo.has(k)) memo.set(k, groundAt(x, z, y)); return memo.get(k); };
  const fits_ = (x, z, y) => {
    const g = ground(x, z, y);
    if (g === null) return null;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const n = ground(x + dx, z + dz, g);
      if (n === null || Math.abs(n - g) > 1) return null;
      for (let k = 2; k <= 4; k++) if (solid(bot.blockAt(new Vec3(x + dx, g + k, z + dz)))) return null;
    }
    return footprint(new Vec3(x, g + 1, z), 1, null) ? null : g;
  };
  const best = new Map([[`${from.x},${from.z}`, 0]]);
  const far = (x, z) => Math.hypot(x - to.x, z - to.z);
  const open = [{ ...from, g: 0, f: far(from.x, from.z), back: null }];
  let close = open[0];
  for (let n = 0; open.length && n < 4000; n++) {
    if (n % 100 === 0) { check(me); await sleep(5); }
    let k = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[k].f) k = i;
    const [c] = open.splice(k, 1);
    if (far(c.x, c.z) < far(close.x, close.z)) close = c;
    if (far(c.x, c.z) < 2.5) break;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dz) continue;
      const [x, z] = [c.x + dx, c.z + dz];
      const y = fits_(x, z, c.y);
      if (y === null || Math.abs(y - c.y) > 1) continue;
      const g = c.g + Math.hypot(dx, dz) + Math.abs(y - c.y) * 0.5;
      if (g >= (best.get(`${x},${z}`) ?? Infinity)) continue;
      best.set(`${x},${z}`, g);
      open.push({ x, y, z, g, f: g + far(x, z), back: c });
    }
  }
  const out = [];
  for (let q = close; q; q = q.back) out.unshift({ x: q.x, y: q.y, z: q.z });
  return out;
}
async function ride(x, z, me) {
  const self = bot;
  const e = bot.vehicle;
  let rode = 0;
  for (let leg = 0, poor = 0; leg < 40 && bot === self && bot.vehicle; leg++) {
    const p = e.position.clone();
    const left_ = Math.hypot(x - p.x, z - p.z);
    if (left_ < 3) break;
    const k = Math.min(1, 40 / left_);
    const here = p.floored();
    const way = await rideRoute({ x: here.x, y: groundAt(here.x, here.z, here.y) ?? here.y - 1, z: here.z }, { x: Math.floor(p.x + (x - p.x) * k), z: Math.floor(p.z + (z - p.z) * k) }, me);
    if (way.length < 4 && ++poor > 1) break;
    for (const c of way.slice(1)) {
      for (;;) {
        check(me);
        if (bot !== self || !bot.vehicle) return rode;
        const [tx, tz] = [c.x + 0.5, c.z + 0.5];
        const d = Math.hypot(tx - p.x, tz - p.z);
        if (d < 0.05) break;
        const step = Math.min(0.4, d);
        const [ux, uz] = [(tx - p.x) / d, (tz - p.z) / d];
        const [nx, nz] = [p.x + ux * step, p.z + uz * step];
        // As high as the highest ground under its body: up first, then on.
        const top = Math.max(...[[0, 0], [0.71, 0.71], [-0.71, 0.71], [0.71, -0.71], [-0.71, -0.71]].map(([a, b]) => groundAt(Math.floor(nx + a), Math.floor(nz + b), Math.floor(p.y)) ?? Math.floor(p.y) - 1)) + 1;
        const yaw = (Math.atan2(-ux, uz) * 180) / Math.PI;
        const go = () => { self._client.write('vehicle_move', { x: p.x, y: p.y, z: p.z, yaw, pitch: 0, onGround: true }); e.position.set(p.x, p.y, p.z); self.entity.position.set(p.x, p.y + 0.8, p.z); };
        if (top > p.y) { p.y = top; go(); await sleep(50); }
        p.x = nx; p.z = nz;
        if (top < p.y) p.y = Math.max(top, p.y - 0.5);
        go();
        rode += step;
        await sleep(50);
        me.progress = `a cavalo, faltam ${Math.round(Math.hypot(x - p.x, z - p.z))} blocos`;
      }
    }
  }
  return rode;
}
async function horseWork({ action, x, z }, me) {
  const what = ['domar', 'selar', 'ir', 'amarrar'].includes(action) ? action : null;
  if (!what) throw new Error('action: domar, selar, ir ou amarrar');
  if (plain(bot.game.dimension) !== 'overworld') throw new Error('só no overworld');
  if (what === 'domar') { if (mine.horse && myHorse()) return { note: 'você já tem o seu cavalo aqui', horse: mine.horse }; const e = await tame(me); return { tamed: e.name, note: 'agora selar, ir e amarrar' }; }
  if (!mine.horse) throw new Error('você ainda não tem cavalo: use domar perto de um selvagem');
  if (!myHorse() && mine.horse.x !== undefined) { await travel(mine.horse.x, mine.horse.y, mine.horse.z, me); await sleep(1500); }
  const e = myHorse();
  if (!e) { mine.horse.lost = (mine.horse.lost || 0) + 1; const gone = mine.horse.lost > 2; if (gone) mine.horse = null; save(); throw new Error(gone ? 'o seu cavalo sumiu de vez: dome outro' : 'não vejo o seu cavalo onde ele ficou'); }
  mine.horse.lost = 0;
  if (what === 'selar') { await saddleUp(e, me); return { saddled: true }; }
  if (what === 'amarrar') { if (mine.horse.tied && knots(new Vec3(...mine.horse.tied).offset(0.5, 0.5, 0.5)).length) return { note: 'já está amarrado', tied_to: mine.horse.tied }; return { tied_to: await tie(e, me) }; }
  if (![+x, +z].every(Number.isFinite)) throw new Error('diga x e z de onde quer ir');
  await saddleUp(e, me);
  await untie(e, me);
  let rode = 0;
  try { await mountHorse(e, me); rode = await ride(+x, +z, me); } finally { await getOff(); if (bot && e.isValid) seenAt(e); }
  const left_ = Math.round(Math.hypot(+x - bot.entity.position.x, +z - bot.entity.position.z));
  const tied = await tie(e, me).catch((err) => { check(me); return { not_tied: err.message }; });
  return { rode: Math.round(rode), at: short(bot.entity.position), ...(left_ > 5 ? { blocks_left: left_, note: 'daqui o cavalo não passa: siga a pé' } : {}), horse: tied };
}

// ---- trading with villagers and the wandering trader. What each one offers is remembered, so she knows what is worth carrying to them ----
const JOBS = ['sem profissão', 'armorer', 'butcher', 'cartographer', 'cleric', 'farmer', 'fisherman', 'fletcher', 'leatherworker', 'librarian', 'mason', 'nitwit', 'shepherd', 'toolsmith', 'weaponsmith'];
const jobOf = (e) => (e.name === 'wandering_trader' ? 'wandering_trader' : JOBS[Number(e.metadata?.find?.((m) => m && typeof m === 'object' && 'villagerProfession' in m)?.villagerProfession ?? Object.values(e.metadata || {}).find((m) => m && typeof m === 'object' && 'villagerProfession' in m)?.villagerProfession)] || 'villager');
const merchants = () => Object.values(bot.entities).filter((e) => (e.name === 'villager' || e.name === 'wandering_trader') && e.position.distanceTo(bot.entity.position) < 48).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
async function openTrader(e, me) {
  for (let i = 0; i < 4 && e.isValid && e.position.distanceTo(bot.entity.position) > 3; i++) { check(me); await walk(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), 20000); }  // it walks about
  let list = null;
  const hear = (packet) => { list = packet; };
  bot._client.on('trade_list', hear);
  try {
    await bot.lookAt(e.position.offset(0, 1.4, 0), true);
    await bot.activateEntityAt(e, e.position.offset(0, 1.2, 0));  // the game takes only the click that says where on the body
    for (let i = 0; i < 25 && !(list && bot.currentWindow); i++) await sleep(100);
  } finally { bot._client.removeListener('trade_list', hear); }
  if (!list || !bot.currentWindow) { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); throw new Error(`o ${jobOf(e)} não quis negociar (sem profissão, criança, dormindo ou ocupado)`); }
  const what = (i) => bot.registry.items[i.itemId]?.name;
  const offers = list.trades.map((t, index) => {
    const base = t.inputItem1.itemCount;
    const price = Math.max(1, Math.min(64, base + t.specialPrice + Math.max(0, Math.floor(base * t.demand * t.priceMultiplier))));
    const gives = { [what(t.inputItem1)]: price };
    if (t.inputItem2?.itemCount) gives[what(t.inputItem2)] = (gives[what(t.inputItem2)] || 0) + t.inputItem2.itemCount;
    return { index, gives, gets: what(t.outputItem), n: t.outputItem.itemCount, left: t.tradeDisabled ? 0 : t.maximumNbTradeUses - t.nbTradeUses };
  });
  const p = short(e.position);
  const dim = plain(bot.game.dimension);
  const known = { id: e.uuid, job: jobOf(e), ...p, dimension: dim, offers: offers.map((o) => ({ gives: o.gives, gets: `${o.n} ${o.gets}`, left: o.left })) };
  mine.traders = [...(mine.traders || []).filter((t) => t.id !== e.uuid), known].slice(-12);
  save();
  return offers;
}
const closeTrader = async () => { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); await sleep(300); };
async function trade({ item, count: want }, me) {
  if (night()) throw new Error('de noite os aldeões dormem: volte de dia');
  const get = item && plain(item);
  if (!merchants().length) {
    const t = (mine.traders || []).filter((k) => k.dimension === plain(bot.game.dimension) && (!get || k.offers.some((o) => o.gets.endsWith(` ${get}`)))).sort((a, b) => Math.hypot(a.x - bot.entity.position.x, a.z - bot.entity.position.z) - Math.hypot(b.x - bot.entity.position.x, b.z - bot.entity.position.z))[0]
      || mine.places.find((m) => /vila/i.test(m.name) && m.dimension === plain(bot.game.dimension));
    if (!t) throw new Error('nenhum aldeão por perto nem vila conhecida: ache uma com activity explorar ou pergunte aos outros');
    me.progress = 'indo até os aldeões';
    await travel(t.x, t.y, t.z, me);
    await sleep(1500);
    if (!merchants().length) throw new Error('cheguei onde eles ficavam e não há aldeão à vista');
  }
  const seen = [];
  const problems = [];
  for (const e of merchants().filter((k) => !/nitwit|sem prof/.test(jobOf(k))).slice(0, 8)) {
    check(me);
    let offers;
    try { offers = await openTrader(e, me); } catch (err) { check(me); problems.push(err.message); continue; }
    try {
      if (!get) { seen.push({ job: jobOf(e), ...short(e.position), offers: offers.filter((o) => o.left).map((o) => `${Object.entries(o.gives).map(([k, n]) => `${n} ${k}`).join(' + ')} -> ${o.n} ${o.gets}`) }); continue; }
      const all = (k) => count(k) + inChests(k, 64) + (bundled()[k] || 0);
      const o = offers.find((k) => k.gets === get && k.left && Object.entries(k.gives).every(([g, n]) => all(g) >= n));
      if (!o) { const same = offers.find((k) => k.gets === get); if (same) problems.push(same.left ? `${jobOf(e)} pede ${Object.entries(same.gives).map(([k, n]) => `${n} ${k}`).join(' + ')} por ${same.n} ${get}` : `${jobOf(e)} esgotou ${get} por hoje`); continue; }
      const times = Math.min(o.left, Math.ceil(clamp(want, 1, 640, 1) / o.n), ...Object.entries(o.gives).map(([g, n]) => Math.floor(all(g) / n)));
      if (Object.entries(o.gives).some(([g, n]) => count(g) < n * times)) { await closeTrader(); await bring(Object.fromEntries(Object.entries(o.gives).map(([g, n]) => [g, n * times])), me); await openTrader(e, me); }
      const w = bot.currentWindow;
      const had = count(get);
      let done = 0;
      while (done < times) {
        check(me);
        me.progress = `trocando ${done}/${times}`;
        bot._client.write('select_trade', { slot: o.index });  // the server puts the price in the two slots by itself
        await sleep(350);
        let some = 0;
        for (; done < times; done++, some++) {
          const free = w.slots.findIndex((s, k) => k >= w.inventoryStart && k < w.inventoryEnd && !s);
          if (free < 0) throw new Error('inventário cheio');
          await click(2);
          if (!w.selectedItem) break;
          await click(free);
        }
        if (!some) break;
      }
      await closeTrader();
      const paid = Object.fromEntries(Object.entries(o.gives).map(([g, n]) => [g, n * done]));
      if (!done) throw new Error('a troca não saiu');
      return { with: jobOf(e), got: { [get]: count(get) - had }, paid, left_today: o.left - done };
    } finally { await closeTrader(); }
  }
  if (!get) return { traders: seen, ...(problems.length ? { problems: problems.slice(0, 3) } : {}), note: 'peça com item o que quer receber (ex. emerald) e count' };
  throw new Error(`ninguém aqui troca ${get} com o que você tem${problems.length ? `: ${problems.slice(0, 4).join('; ')}` : ''}`);
}

// ---- the Nether: a portal made by hand, down for quartz and back; and rails, from copper as this server allows ----
const inNether = () => plain(bot.game.dimension) === 'the_nether';
const still = (p, name) => { const b = bot.blockAt(p); return b?.name === name && Number(b.getProperties().level) === 0; };
const stand = async (p, me) => { for (let i = 0; i < 3 && Math.hypot(p.x + 0.5 - bot.entity.position.x, p.z + 0.5 - bot.entity.position.z) > 0.6; i++) await walk(new goals.GoalBlock(p.x, p.y, p.z), 15000).catch(() => check(me)); };

// A bucket at cell p: pours what is in it against a wall of the cell, or, empty, takes the source that is there.
async function bucketAt(p, item, me) {
  const pour = item !== 'bucket';
  const had = count(item);
  if (!had) throw new Error(`falta ${item}`);
  await bot.equip(itemNamed(item), 'hand');
  const lift = p.y + 0.5 > bot.entity.position.y + 1.62 ? 0.32 : 0;  // over the edge of the block below, not grazing it
  const aims = pour ? FACES.filter((f) => solid(bot.blockAt(p.plus(f)))).sort((a, b) => Math.abs(a.y) - Math.abs(b.y)).map((f) => p.offset(0.5 + f.x * 0.49, 0.5 + (f.y ? f.y * 0.49 : lift), 0.5 + f.z * 0.49)) : [p.offset(0.5, 0.8, 0.5), p.offset(0.5, 0.4, 0.5)];
  for (const aim of aims) {
    check(me);
    await bot.lookAt(aim, true);
    await sleep(120);
    if (pour) {
      // The server sees her a step behind or ahead of here: it has to be the same cell from a hand's breadth around too.
      const eye = bot.entity.position.offset(0, 1.62, 0);
      const way = aim.minus(eye).normalize();
      const lands = ([dx, dy, dz]) => { const hit = bot.world.raycast(eye.offset(dx, dy, dz), way, 4.5); const f = hit && [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][hit.face]; return !!f && hit.position.offset(...f).equals(p); };
      if (![[0, 0, 0], [0, 0.12, 0], [0, -0.2, 0], [0.12, 0, 0], [-0.12, 0, 0]].every(lands)) { if (process.env.DEBUG) { const h = bot.world.raycast(eye, way, 4.5); send({ event: 'aim', p: key(p), aim: key(aim), eye: key(eye), hit: h && `${h.name} ${key(h.position)} ${h.face}` }); } continue; }
    }
    bot.activateItem();
    for (let i = 0; i < 10 && count(item) >= had; i++) await sleep(100);
    if (count(item) < had) return true;
  }
  return false;
}

// Lava sources she can fill buckets from: the open pools up here first, then the lakes at the bottom.
async function fetchLava(want, me) {
  const goal = Math.min(want, count('bucket') + count('lava_bucket'));
  const pools = () => bot.findBlocks({ matching: bot.registry.blocksByName.lava.id, maxDistance: 96, count: 4000 }).filter((p) => still(p, 'lava') && empty(bot.blockAt(p.offset(0, 1, 0))) && !nextDoor(p, 2));
  const at = bot.entity.position;
  const dear = (p) => Math.hypot(p.x - at.x, p.z - at.z) + 3 * Math.abs(p.y - at.y);
  const m = mine.lava;
  const back = Object.hasOwn(mine.homes, 'lava');
  if (back) await ops.home({ action: 'go', name: 'lava' }, me).catch(() => check(me));
  else if (m && m.dimension === plain(bot.game.dimension) && Math.hypot(m.x - at.x, m.z - at.z) > 90) await travel(m.x, null, m.z, me);
  await sleep(500);
  const p = pools().sort((a, b) => dear(a) - dear(b))[0];
  if (!p) throw new Error('não achei lava num raio de 96 blocos: procure com a atividade explorar, ou desça a mina até y -54');
  me.progress = `buscando lava em ${key(p)}`;
  if (p.distanceTo(bot.entity.position) > 5) {
    if (Math.abs(p.y - bot.entity.position.y) > 14) {
      await stairsTo(p.offset(0, 1, 0), me);
    }
    await walk(new goals.GoalNear(p.x, p.y + 1, p.z, 3), 90000).catch(() => check(me));
  }
  const bad = new Set();
  for (let i = 0; i < 30 && count('lava_bucket') < goal && count('bucket'); i++) {
    check(me);
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const open = (q) => { const c = q.offset(0.5, 0.8, 0.5); return !bot.world.raycast(eye, c.minus(eye).normalize(), eye.distanceTo(c) - 0.1); };
    const q = pools().filter((k) => !bad.has(key(k)) && k.distanceTo(p) < 24).sort((a, b) => reach(a) - reach(b));
    const c = q.find((k) => reach(k) < 4.2 && open(k));
    if (c) { if (!(await bucketAt(c, 'bucket', me))) bad.add(key(c)); continue; }
    if (!q.length) break;
    const was = bot.entity.position.clone();
    await walk(new goals.GoalNear(q[0].x, q[0].y + 1, q[0].z, 2), 20000).catch(() => check(me));
    if (bot.entity.position.distanceTo(was) < 0.5) bad.add(key(q[0]));
  }
  if (!count('lava_bucket')) throw new Error(`não alcancei a lava em ${key(p)}`);
  mine.lava = { ...short(bot.entity.position), dimension: plain(bot.game.dimension) };
  save();
  if (count('lava_bucket') < want && !back && Object.keys(mine.homes).length < HOMES && !readHouse(bot.entity.position)) await ops.home({ action: 'set', name: 'lava' }, me).catch(() => check(me));
}

const portals = () => bot.findBlocks({ matching: bot.registry.blocksByName.nether_portal.id, maxDistance: 80, count: 200 }).filter((p) => bot.blockAt(p.offset(0, -1, 0))?.name !== 'nether_portal').sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
const FRAME = [[1, 0], [2, 0], [0, 1], [3, 1], [0, 2], [3, 2], [0, 3], [3, 3], [1, 4], [2, 4]];  // the corners are not needed

async function growPortal(me) {
  if (inNether()) throw new Error('já está no Nether');
  const old = portals()[0];
  if (old) { mine.portals = { ...mine.portals, overworld: short(old) }; save(); return { portal: short(old), note: 'já existe um portal aqui perto: use esse' }; }
  await goHome(me);
  if (!mine.gate) { const s = openGround(7, 5); mine.gate = { x: s.x + 1, y: s.ground_y, z: s.z + 3 }; save(); }
  const g = new Vec3(mine.gate.x, mine.gate.y, mine.gate.z);
  const front = g.offset(1, 1, -2);
  await travel(front.x, front.y, front.z, me);
  const cell = ([x, y]) => g.offset(x, y, 0);
  const left_ = () => FRAME.filter((c) => bot.blockAt(cell(c))?.name !== 'obsidian');
  const done = () => FRAME.length - left_().length;
  const wall = [1, 2, 3, 4].flatMap((y) => [0, 1, 2, 3].map((x) => g.offset(x, y, 1)));
  if (left_().length) {
    await bring({ obsidian: left_().length, flint_and_steel: 1 }, me);
    if (count('obsidian') < left_().length && bestOf('pickaxe')?.name === 'diamond_pickaxe') await ops.collect({ block: 'obsidian', count: left_().length - count('obsidian') }, me).catch(() => check(me));
    const cast = left_().length - count('obsidian');
    if (cast > 0) {  // no obsidian: lava poured in its place, beside water, turns into it
      await bring({ lava_bucket: cast }, me);
      const lack = Math.min(4, cast) - count('bucket') - count('lava_bucket');
      if (lack > 0) await bring({ bucket: count('bucket') + lack }, me);
      for (let k = Math.min(4, cast) - count('bucket') - count('lava_bucket'); k > 0; k--) await ops.craft({ item: 'bucket', count: 1 }, me).catch(() => check(me));
      if (!count('bucket') && !count('lava_bucket')) throw new Error('falta balde: 3 iron_ingot ou 3 copper_ingot cada, e com 3 ou 4 a obsidiana sai em poucas viagens');
      await fetchWater(me);
      if (!count('water_bucket')) throw new Error('falta 1 water_bucket para fazer a obsidiana');
    }
    const block = () => ['cobblestone', 'dirt', 'cobbled_deepslate'].find((n) => count(n) >= 17);
    await bring({ cobblestone: 20 }, me);
    if (!block()) await ops.collect({ block: 'dirt', count: 20 }, me);
    const b = block();
    if (!b) throw new Error('faltam 17 pedras ou terras para o molde');
    await travel(front.x, front.y, front.z, me);
    for (const p of wall) { check(me); if (empty(bot.blockAt(p))) { me.progress = 'portal: molde'; if (!bot.blockAt(p).name.endsWith('air')) await dig(bot.blockAt(p)); await place(count(b) ? b : block() || b, p); } }
    for (let trips = 0; left_().length && trips < 12; trips++) {
      check(me);
      me.progress = `portal: ${done()}/10 de obsidiana`;
      if (!count('obsidian') && !count('lava_bucket')) {
        await fetchLava(left_().length, me);
        me.progress = `portal: ${done()}/10 de obsidiana, voltando com lava`;
        if (bot.entity.position.distanceTo(front) > 50 && mine.homes.casa) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
        await travel(front.x, front.y, front.z, me);
      }
      if (!count('obsidian') && !count('water_bucket')) await fetchWater(me);
      for (const c of left_()) {
        check(me);
        const p = cell(c);
        const was = bot.blockAt(p);
        if (!empty(was)) await dig(was);
        if (count('obsidian')) { await place('obsidian', p); continue; }
        if (!count('lava_bucket')) break;
        const w = p.offset(c[1] === 4 ? (c[0] === 1 ? -1 : 1) : 0, c[1] === 4 ? 0 : 1, 0);
        const face = front.offset((c[1] === 4 ? c[0] === 1 : c[0] > 1) ? 1 : 0, 0, 0);  // straight before its half of the frame; for the top, across the opening
        const cast_ = () => bot.blockAt(p)?.name === 'obsidian';
        for (let i = 0; i < 4 && !cast_() && count('lava_bucket'); i++) {
          await stand(face, me);
          await center();
          await sleep(300);  // up from the crouch, on the server too
          const inWay = bot.world.raycast(bot.entity.position.offset(0, 1.62, 0), w.offset(0.5, 0.5, 0.9).minus(bot.entity.position.offset(0, 1.62, 0)).normalize(), 4);
          if (inWay && inWay.position.z < g.z && inWay.position.y > g.y && NATURAL.has(inWay.name)) await dig(inWay).catch(() => check(me));
          try {
            if (!still(w, 'water') && !(await bucketAt(w, 'water_bucket', me))) continue;
            for (let k = 0; k < 10 && !wet(p); k++) await sleep(50);
            // At once, before the current reaches her feet and spoils the aim; and never without water there, or it would run.
            if (wet(p) && c[1] === 4) await stand(front.offset(c[0] - 1, 0, 0), me);
            if (wet(p) && await bucketAt(p, 'lava_bucket', me)) for (let k = 0; k < 20 && !cast_(); k++) await sleep(100);
          } finally {
            await sleep(150);
            const spilt = () => [w, ...[-2, -1, 0].flatMap((dz) => [1, 2, 3, 4].flatMap((y) => [-1, 0, 1, 2, 3, 4].map((x) => g.offset(x, y, dz))))].filter((q) => still(q, 'water'));
            for (let k = 0; k < 6 && !count('water_bucket') && count('bucket') && !me.cancelled; k++) { const q = spilt()[k % Math.max(1, spilt().length)]; if (!q) break; await stand(face, me); await bucketAt(q, 'bucket', me); }
          }
          if (process.env.DEBUG) send({ event: 'pour', p: key(p), now: bot.blockAt(p)?.name, at: key(bot.entity.position) });
          await sleep(cast_() ? 600 : 1800);  // the current runs off
        }
        if (bot.blockAt(p)?.name === 'obsidian') own(bot.blockAt(p));
        await sleep(400);
      }
    }
    if (left_().length) return { finished: false, obsidian: `${done()}/10`, note: 'chame de novo: continua de onde parou' };
  }
  if (Object.hasOwn(mine.homes, 'lava')) await ops.home({ action: 'delete', name: 'lava' }, me).catch(() => check(me));
  await sleep(1500);
  for (const p of [...wall].reverse()) if (owns(bot.blockAt(p)) && solid(bot.blockAt(p))) { me.progress = 'portal: tirando o molde'; await dig(bot.blockAt(p)).catch(() => check(me)); }
  await pickUp(8, me);
  // Fire inside it opens it.
  await bring({ flint_and_steel: 1 }, me);
  if (!count('flint_and_steel')) {
    await bring({ flint: 1, iron_ingot: 1 }, me);
    for (let i = 0; i < 6 && !count('flint'); i++) { me.progress = 'procurando flint no cascalho'; const r = await ops.collect({ block: 'gravel', count: 10 }, me); if (!r.dug) break; }
    if (!count('flint')) throw new Error('portal montado, falta acender: 1 flint (sai do cascalho) e 1 iron_ingot fazem flint_and_steel');
    await ops.craft({ item: 'flint_and_steel', count: 1 }, me);
  }
  me.progress = 'acendendo o portal';
  await travel(front.x, front.y, front.z, me);
  const lit = () => bot.blockAt(g.offset(1, 1, 0))?.name === 'nether_portal';
  for (let i = 0; i < 4 && !lit(); i++) {
    for (const p of [1, 2, 3].flatMap((y) => [1, 2].map((x) => g.offset(x, y, 0)))) { const b = bot.blockAt(p); if (b && !b.name.endsWith('air') && !/^(water|fire|nether_portal)$/.test(b.name)) await dig(b); }
    await stand(front.offset(0, 0, 1), me);
    await bot.equip(itemNamed('flint_and_steel'), 'hand');
    await bot.lookAt(g.offset(1.5, 1, 0.5), true);
    await sleep(150);
    await bot.activateBlock(bot.blockAt(g.offset(1, 0, 0)), new Vec3(0, 1, 0));
    await sleep(1000);
  }
  if (!lit()) throw new Error('o portal não acendeu');
  mine.portals = { ...mine.portals, overworld: short(g.offset(1, 1, 0)) };
  save();
  return { finished: true, portal: mine.portals.overworld, note: 'aceso. nether_trip vai buscar quartzo' };
}

async function throughPortal(me) {
  const from = plain(bot.game.dimension);
  const known = mine.portals?.[from];
  let p = portals()[0];
  if (!p && known) { await travel(known.x, known.y, known.z, me); await sleep(1000); p = portals()[0]; }
  if (!p) throw new Error('não vejo portal por aqui');
  me.progress = 'entrando no portal';
  if (p.distanceTo(bot.entity.position) > 30) await travel(p.x, p.y, p.z, me).catch(() => check(me));
  const gone = () => plain(bot.game.dimension) !== from;
  for (let i = 0; i < 4 && !gone(); i++) {
    await walk(new goals.GoalBlock(p.x, p.y, p.z), 20000).catch(() => { if (!gone()) check(me); });
    if (!gone()) await center().catch(() => {});
    for (let k = 0; k < 80 && !gone(); k++) { check(me); await sleep(100); }
  }
  if (!gone()) throw new Error('entrei no portal e não aconteceu nada');
  for (let i = 0; i < 60 && !portals().length; i++) { check(me); await sleep(250); }
  await sleep(1000);
  const out = portals()[0] || bot.entity.position.floored();
  mine.portals = { ...mine.portals, [from]: short(p), [plain(bot.game.dimension)]: short(out) };
  save();
  return out;
}

async function backHome(me) {
  if (plain(bot.game.dimension) !== 'overworld') {
    me.progress = 'voltando do Nether';
    if (mine.homes.casa) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
    if (plain(bot.game.dimension) !== 'overworld') { const p = await throughPortal(me); await walk(new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, 3)), 8000).catch(() => check(me)); }  // standing in it she would go back
    await sleep(1500);
  }
}

async function netherTrip({ count: want, graves }, me) {
  const goal = Math.floor(clamp(want, 8, 192, 64));
  if (!inNether()) {
    if (bot.health < 16) { await eat().catch(() => {}); if (bot.health < 12) throw new Error('vida baixa: coma e descanse antes de ir'); }
    await goHome(me);
    await ops.gear({}, me).catch(() => check(me));
    if (!graves && !(bestOf('pickaxe') && bestOf('sword') && ['helmet', 'chestplate', 'leggings', 'boots'].filter((k) => bestOf(k)).length >= 3)) throw new Error('para o Nether vá com picareta, espada e pelo menos 3 peças de armadura');
    if (onHer() < 10) await getFood(16, me).catch(() => check(me));
    if (!graves && onHer() < 6) throw new Error('pouca comida para o Nether: 10 ou mais');
    if (bot.inventory.emptySlotCount() < 10) await ops.store({}, me).catch(() => check(me));
    // Piglins leave alone who wears a piece of gold.
    await bring({ golden_boots: 1 }, me);
    if (!count('golden_boots') && bot.inventory.slots[WORN.boots]?.name !== 'golden_boots') { await bring({ gold_ingot: 4 }, me); if (count('gold_ingot') >= 4) await ops.craft({ item: 'golden_boots', count: 1 }, me).catch(() => check(me)); }
    await bring({ cobblestone: 64 }, me);
    if (!portals()[0]) { const r = await growPortal(me); if (r.finished === false) return r; }
    await throughPortal(me);
  }
  await dress();
  const start = bot.entity.position.clone();
  const had = count('quartz');
  const ores = {};
  let why = '';
  try {
    if (dueGrave()) await fetchGraves(me);
    if (!graves && inNether()) {
      const id = bot.registry.blocksByName.nether_quartz_ore.id;
      const bad = new Set();
      const got = () => count('quartz') - had;
      let legs = 0;
      const turn = (mine.quartz = (mine.quartz || 0) + 1) * 2.4;
      const until = Date.now() + 14 * 60000;
      while (got() < goal && Date.now() < until && inNether()) {
        check(me);
        me.progress = `no Nether: ${got()}/${goal} quartzo`;
        await upkeep();
        for (let i = 0; i < 20 && bot.health < 13 && !foe(16); i++) { check(me); if (bot.food < 20) await eat().catch(() => {}); await sleep(1000); }
        why = enough();
        if (why || bot.health < 11) { why = why || 'vida baixa'; break; }
        const p = bot.findBlocks({ matching: id, maxDistance: 40, count: 200 }).find((q) => !bad.has(key(q)) && exposed(q) && !risky(q) && q.distanceTo(start) < 160);
        if (p) {
          bad.add(key(p));
          try { await dig(bot.blockAt(p)); ores.nether_quartz_ore = (ores.nether_quartz_ore || 0) + 1; await vein(p, me, ores); await pickUp(6, me); } catch (e) { check(me); if (process.env.DEBUG) send({ event: 'quartz', at: key(p), error: e.message, from: key(bot.entity.position) }); }
          continue;
        }
        if (legs >= 8) { why = 'não achei mais quartzo à vista'; break; }
        const a = turn + Math.floor(legs / 3) * 1.6;
        const at = bot.entity.position;
        await walk(new goals.GoalNearXZ(at.x + 24 * Math.cos(a), at.z + 24 * Math.sin(a), 5), 40000).catch(() => check(me));
        legs++;
      }
      if (!why && got() < goal) why = 'tempo';
    }
  } finally { if (!me.cancelled && bot) await backHome(me); }
  await dress();
  const put = graves ? null : await ops.store({ keep: ['quartz'] }, me).catch(() => { check(me); return null; });
  return { quartz: count('quartz') - had, ores, ...(why ? { stopped: why } : {}), ...(mine.graves.some((k) => k.dimension === 'the_nether') ? { graves_there: true } : {}), ...(put?.stored ? { stored: put.stored } : {}), note: 'quartzo é para enfeitar: 4 quartz = 1 quartz_block; dele saem quartz_pillar, chiseled, stairs e slab. decorate já faz colunas com ele' };
}

// Left there by a stop, a death or a restart: she comes back by herself; and what she lost there she goes for, by the portal.
let strayed = 0;
setInterval(() => {
  if (!ready || !bot.health || bot.isSleeping || caring) return;
  const busy = job && !job.done;
  if (inNether()) {
    if (busy) { strayed = 0; return; }
    if (++strayed < 12) return;
    strayed = 0;
    run('voltar do Nether', async (me) => { if (dueGrave()) await fetchGraves(me); await backHome(me); return { at: short(bot.entity.position) }; }, null, 10 * 60 * 1000, true, true).catch(() => {});
    return;
  }
  const g = mine.graves.find((k) => k.dimension === 'the_nether' && k.tries < 3 && k.next <= Date.now());
  if (!g || !mine.portals?.overworld || (busy && !job.auto) || night() || bot.health < 18 || foe() || dueGrave()) return;
  g.next = Date.now() + 20 * 60000;
  save();
  send({ event: 'auto', name: 'lápide no Nether' });
  run('lápide no Nether', (me) => netherTrip({ graves: true }, me), null, 15 * 60 * 1000, 'parei para buscar a lápide no Nether', true).then((r) => { if (!r.running) send({ event: 'job', name: 'lápide no Nether', result: r }); }, () => {});
}, 5000);

// ---- rails ----
// The way for a track: one block of climb at a time, and never a curve on or right beside a climb.
async function railRoute(from, to, h, me) {
  const seen = new Map();
  const tiles = new Set((mine.path?.tiles || []).filter((t) => t[4]).map(([x, , z]) => `${x},${z}`));  // the steps of the path stay
  // The front of the house and the path stay free: it may cross them where there is no other way, never run along them.
  const walked = new Set((mine.path?.tiles || []).map(([x, , z]) => `${x},${z}`));
  const inFront = (x, z) => { const [f, a] = [(x - h.door.x) * h.out[0] + (z - h.door.z) * h.out[1], Math.abs((x - h.door.x) * h.out[1] + (z - h.door.z) * h.out[0])]; return f > 0 && f < 9 && a < 8; };
  const dear = (x, z) => (walked.has(`${x},${z}`) || inFront(x, z) ? 25 : 0);
  const lamps = new Set((mine.path?.lamps || []).map(([x, , z]) => `${x},${z}`));
  const ground = (x, z, y) => { const k = `${x},${z}`; if (!seen.has(k)) { const g = groundAt(x, z, y); seen.set(k, g === null || tiles.has(k) || lamps.has(k) || footprint(new Vec3(x, g + 1, z), 0, h) ? null : g); } return seen.get(k); };
  const best = new Map();
  const open = [{ ...from, g: 0, f: 0, dir: -1, dy: 0, back: null }];
  for (let n = 0; open.length && n < 14000; n++) {
    if (n % 150 === 0) { check(me); await sleep(5); }
    let k = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[k].f) k = i;
    const [c] = open.splice(k, 1);
    if (Math.abs(c.x - to.x) + Math.abs(c.z - to.z) <= 1) { const out = []; for (let q = c; q; q = q.back) out.unshift({ x: q.x, y: q.y, z: q.z, dir: q.dir }); return out; }
    SIDEWAYS.forEach((d, dir) => {
      if (c.dir >= 0 && SIDEWAYS[c.dir].x === -d.x && SIDEWAYS[c.dir].z === -d.z) return;
      const [x, z] = [c.x + d.x, c.z + d.z];
      const y = ground(x, z, c.y);
      if (y === null || Math.abs(y - c.y) > 1) return;
      const dy = y - c.y;
      const turned = c.dir >= 0 && dir !== c.dir;
      if ((turned && (dy || c.dy)) || (c.dy < 0 && dy > 0)) return;
      const g = c.g + 1 + (turned ? 1.5 : 0) + (dy ? 0.6 : 0) + dear(x, z);
      const id = `${x},${z},${dir},${dy}`;
      if (g >= (best.get(id) ?? Infinity)) return;
      best.set(id, g);
      open.push({ x, y, z, g, f: g + Math.abs(x - to.x) + Math.abs(z - to.z), dir, dy, back: c });
    });
  }
  return null;
}

async function castRails(n, me) {
  await bring({ rail: n }, me);
  if (count('rail') < n) await inCopper('rail', n - count('rail'), me);
  const lots = Math.ceil((n - count('rail')) / 16);
  if (lots > 0 && inStock(/^iron_ingot$/) >= 6 * lots + 12) { await bring({ iron_ingot: 6 * lots, stick: lots }, me); await ops.craft({ item: 'rail', count: 16 * lots }, me).catch(() => check(me)); }
}

const isRailBlock = (b) => /rail$/.test(b?.name || '') && b.boundingBox === 'empty';
async function railWork({ action, x, z, seats }, me) {
  if (plain(bot.game.dimension) !== 'overworld') throw new Error('só no overworld');
  if (action === 'andar') return rideCart(me);
  if (action === 'trem') return trainWork(seats, me);
  if (/^(tirar|remover)$/.test(action || '')) {
    if (!mine.rail) throw new Error('você não tem trilho');
    let out = 0;
    if (mine.train && trainTrack() === mine.rail) out = await takeTrain(mine.rail.cells.map((c) => new Vec3(...c)), me);
    for (const c of mine.rail.cells) {
      check(me);
      const p = new Vec3(...c);
      if (!bot.blockAt(p) || p.distanceTo(bot.entity.position) > 24) await travel(p.x, p.y, p.z, me).catch(() => check(me));
      for (const q of [p, ...SIDEWAYS.map((d) => p.plus(d))]) { const b = bot.blockAt(q); if (isRailBlock(b) || (b?.name === 'redstone_torch' && owns(b))) { me.progress = `tirando o trilho: ${out}`; await dig(b).then(() => out++, () => check(me)); } }
      if (out % 8 === 0) await pickUp(5, me);
    }
    for (const s of mine.rail.stations || []) if (s?.rail) {
      const e = new Vec3(...s.stand);
      if (e.distanceTo(bot.entity.position) > 16) await travel(e.x, null, e.z, me).catch(() => check(me));
      for (const [x, y, z] of [...s.blocks].reverse()) { const b = bot.blockAt(new Vec3(x, y, z)); if (owns(b)) await dig(b).then(() => out++, () => check(me)); }
    }
    await pickUp(12, me);
    const left = mine.rail.cells.filter((c) => isRailBlock(bot.blockAt(new Vec3(...c)))).length;
    if (!left) { mine.rail = null; save(); }
    return { removed: out, ...(left ? { left } : {}), note: left ? 'chame de novo' : 'sem trilho. Se passava pelo caminho, build_path conserta; rail construir faz outro, saindo de trás da casa' };
  }
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa');
  const aim = Number.isFinite(+x) && Number.isFinite(+z) && x !== undefined && z !== undefined ? { x: Math.floor(+x), z: Math.floor(+z), what: 'ponto' } : mine.pit && !mine.pit.closed ? { x: mine.pit.x, z: mine.pit.z, what: 'mina' } : null;
  let t = mine.rail;
  if (t?.done && aim?.what === 'ponto' && (t.to.x !== aim.x || t.to.z !== aim.z)) throw new Error('você já tem uma linha, e outra apagaria essa: rail tirar primeiro, se for trocar de lugar. O trilho de um túnel é com rail_tunnel');
  if (!t || (aim && x !== undefined && (t.to.x !== aim.x || t.to.z !== aim.z))) {
    if (!aim) throw new Error('para onde? diga x e z: a mina, a casa da outra IA, um lugar seu');
    if (Math.hypot(aim.x - h.door.x, aim.z - h.door.z) > 90) throw new Error('longe demais: até 90 blocos por vez');
    me.progress = 'procurando por onde passar o trilho';
    const side = [h.out[1], h.out[0]];
    const deep = h.out[0] ? h.x2 - h.x1 : h.z2 - h.z1;
    const wide = (h.out[0] ? h.z2 - h.z1 : h.x2 - h.x1) >> 1;
    let line = null;
    // It starts behind the house, a little to one side of a back door; failing that, at one of its sides. Never in front.
    for (const [f, s] of [[-deep - 3, 2], [-deep - 3, -2], [-deep - 4, 4], [-deep - 4, -4], [-deep - 6, 3], [-deep - 6, -3], [-deep - 9, 2], [-deep - 9, -2], [-(deep >> 1), wide + 4], [-(deep >> 1), -wide - 4]]) {
      const c = { x: h.door.x + h.out[0] * f + side[0] * s, z: h.door.z + h.out[1] * f + side[1] * s };
      const g = groundAt(c.x, c.z, h.door.y - 1);
      if (g === null || footprint(new Vec3(c.x, g + 1, c.z), 0, h)) continue;
      line = await railRoute({ x: c.x, y: g, z: c.z }, aim, h, me);
      if (line) break;
    }
    if (!line || line.length < 6) throw new Error('não achei por onde passar um trilho até lá: tem água, parede ou barranco no caminho');
    t = mine.rail = { to: aim, cells: line.map((c) => [c.x, c.y + 1, c.z]) };
    save();
  }
  return layTrack(t, me);
}
// ---- a station at each end of the line: a low ramp up to a rail that brakes the cart against a stopper, a button on the stopper
// that sends it off again, a platform with a step to get on from, and a lamp ----
const colOf = (p) => `${p.x},${p.z}`;
const endRail = (t, p) => (t.stations || []).some((s) => s && s.rail && s.rail.join() === key(p));
const STATION = { solid: (b) => solid(b) && fullCube(b), slab: (b) => /_slab$/.test(b.name) || fullCube(b), post: (b) => /_(wall|fence)$/.test(b.name), lamp: (b) => /(lantern|torch)$/.test(b.name), button: (b) => /_button$/.test(b.name) };
function planStation(t, last) {
  const line = (last ? [...t.cells].reverse() : [...t.cells]).map((c) => new Vec3(...c));
  const h = readHouse();
  const walked = new Set([...(mine.path?.tiles || []), ...(mine.path?.lamps || [])].map(([x, , z]) => `${x},${z}`));
  const m = mine.pit;
  const onMouth = (p) => {
    if (!m) return false;
    const [wx, wz] = LINE[m.way];
    const [f, a] = [(p.x - m.x) * wx + (p.z - m.z) * wz, Math.abs((p.x - m.x) * wz + (p.z - m.z) * wx)];
    return f > -2 && f < 8 && a < 2;
  };
  for (let i = 0; i < 9 && i + 12 < line.length; i++) {
    const [e, n1, n2] = [line[i], line[i + 1], line[i + 2]];
    const a = n1.minus(e);
    if (a.y || !n2.minus(n1).equals(a)) continue;
    const cut = new Set(line.slice(0, i).map(colOf));
    const track = new Set(line.slice(i).map(colOf));
    const clear = (p) => { const b = bot.blockAt(p); return !!b && (empty(b) || isRailBlock(b) || b.name === 'redstone_torch' || (cut.has(colOf(p)) && owns(b)) || (owns(b) && /_button$|_wall$|torch$/.test(b.name))); };
    const room = (p) => !track.has(colOf(p)) && !walked.has(colOf(p)) && !footprint(p, 0, h) && !onMouth(p) && clear(p.offset(0, 1, 0)) && clear(p.offset(0, 2, 0))
      && (clear(p) || fullCube(bot.blockAt(p))) && (solid(bot.blockAt(p.offset(0, -1, 0))) || solid(bot.blockAt(p.offset(0, -2, 0))));
    const back = e.minus(a);
    if (!room(back) || !clear(e.offset(0, 1, 0)) || !clear(e.offset(0, 2, 0)) || !clear(n1.offset(0, 1, 0)) || !clear(n1.offset(0, 2, 0))) continue;
    for (const s of [new Vec3(a.z, 0, a.x), new Vec3(-a.z, 0, -a.x)]) {
      const by = (k) => e.plus(a.scaled(k)).plus(s);
      if (![-1, 0, 1, 2].every((k) => room(by(k)))) continue;
      const blocks = [];
      const put = (p, kind) => { if (kind === 'solid' || kind === 'slab') { const g = p.offset(0, -1, 0); if (!solid(bot.blockAt(g))) blocks.push([g.x, g.y, g.z, 'solid']); } blocks.push([p.x, p.y, p.z, kind]); };
      put(back, 'solid'); put(e, 'solid'); put(by(-1), 'solid'); put(by(0), 'solid'); put(by(1), 'solid'); put(by(2), 'slab');
      blocks.push([back.x, back.y + 1, back.z, 'solid'], [by(-1).x, by(-1).y + 1, by(-1).z, 'post'], [by(-1).x, by(-1).y + 2, by(-1).z, 'lamp'], [back.x, back.y + 2, back.z, 'button']);
      const stand_ = by(0);
      return { rail: [e.x, e.y + 1, e.z], ramp: [n1.x, n1.y, n1.z], stand: [stand_.x, stand_.y + 1, stand_.z], button: [back.x, back.y + 2, back.z], blocks, spare: line.slice(0, i).map((c) => [c.x, c.y, c.z]) };
    }
  }
  return null;
}
const stationWear = (s) => s.blocks.filter(([x, y, z, kind]) => { const b = bot.blockAt(new Vec3(x, y, z)); return b && !STATION[kind](b); });
async function buildStation(t, s, me) {
  const V = (c) => new Vec3(...c);
  const at = V(s.stand);
  if (at.distanceTo(bot.entity.position) > 16) await travel(at.x, null, at.z, me);
  me.progress = 'montando a estação do trilho';
  for (const c of s.spare || []) { const b = bot.blockAt(V(c)); if (isRailBlock(b) || (b && owns(b) && !empty(b))) await dig(b).catch(() => check(me)); }
  s.spare = [];
  const low = bot.blockAt(V(s.rail).offset(0, -1, 0));
  if (isRailBlock(low)) await dig(low).catch(() => check(me));
  const stock = (n) => count(n) + inChests(n, 64);
  const lack = stationWear(s);
  const need = (kind) => lack.filter((b) => b[3] === kind).length;
  const rock = ['stone_bricks', 'cobblestone', 'cobbled_deepslate', 'oak_planks', 'spruce_planks'].find((n) => stock(n) >= need('solid') + 8) || 'cobblestone';
  const slab = `${rock.replace(/bricks$/, 'brick').replace(/_planks$/, '')}_slab`;
  const post = /planks$/.test(rock) ? `${rock.replace('_planks', '')}_fence` : `${rock.replace(/bricks$/, 'brick')}_wall`;
  const lamp = stock('lantern') ? 'lantern' : 'torch';
  const make = async (names, n) => { for (const name of names) { if (count(name) >= n) return name; if (stock(name)) await bring({ [name]: n }, me).catch(() => check(me)); if (count(name) >= n) return name; await ops.craft({ item: name, count: n }, me).catch(() => check(me)); if (count(name) >= n) return name; } return null; };
  const missing = [];
  if (lack.length) await bring({ [rock]: need('solid') + (need('slab') + need('post') ? 9 : 0) }, me).catch(() => check(me));
  const names = { solid: rock };
  if (need('slab')) names.slab = await make([slab, 'cobblestone_slab', 'oak_slab'], 1);
  if (need('post')) names.post = await make([post, 'cobblestone_wall', 'oak_fence'], 1);
  if (need('lamp')) names.lamp = await make([lamp, 'torch'], 1);
  if (need('button')) names.button = await make(['stone_button', 'oak_button', 'spruce_button', 'birch_button'], 1);
  for (const [x, y, z, kind] of lack) {
    check(me);
    const p = new Vec3(x, y, z);
    if (!names[kind] || !count(names[kind])) { if (!missing.includes(names[kind] || kind)) missing.push(names[kind] || kind); continue; }
    try { const b = bot.blockAt(p); if (!empty(b)) await dig(b); await place(names[kind], p, 'down'); } catch (e) { check(me); missing.push(`${kind}: ${e.message}`); }
  }
  // The rail at the top, powered only while the button is down; then the ramp again, so that it leans on it.
  const top = V(s.rail);
  if (bot.blockAt(top)?.name !== 'powered_rail') {
    const gold = await make(stock('powered_rail') || (inStock(/^gold_ingot$/) >= 6 && inStock(/^redstone$/) >= 1) ? ['powered_rail'] : [], 1);
    const kind = gold || await make(['rail'], 1);
    if (!gold) missing.push('powered_rail (6 gold_ingot, 1 redstone, 1 stick): sem ele o botão não empurra o carrinho');
    if (kind && !(isRailBlock(bot.blockAt(top)) && kind === 'rail')) { if (isRailBlock(bot.blockAt(top))) await dig(bot.blockAt(top)); await place(kind, top, 'down').catch((e) => { check(me); missing.push(e.message); }); }
  }
  const ramp = V(s.ramp);
  const leans = () => /^ascending/.test(String(bot.blockAt(ramp)?.getProperties?.().shape || ''));
  await sleep(200);
  if (!leans()) { const b = bot.blockAt(ramp); if (isRailBlock(b)) await dig(b).catch(() => check(me)); await pickUp(4, me); await make(['rail'], 1); await place('rail', ramp, 'down').catch((e) => { check(me); missing.push(e.message); }); await sleep(200); }
  await pickUp(5, me);
  return { done: !stationWear(s).length && isRailBlock(bot.blockAt(top)) && leans(), missing };
}
// Both of them, planned once: the line is cut back to where one fits, off the house, the path and the mouth of the mine.
async function stations(t, me) {
  t.stations = t.stations || [null, null];
  const out = {};
  for (const last of [false, true]) {
    const name = last ? 'chegada' : 'saída';
    let s = t.stations[last ? 1 : 0];
    if (!s) {
      const e = t.cells[last ? t.cells.length - 1 : 0];
      if (new Vec3(...e).distanceTo(bot.entity.position) > 16) await travel(e[0], null, e[2], me);
      s = planStation(t, last);
      if (!s) { out[name] = 'não achei espaço livre para a estação nesta ponta'; t.stations[last ? 1 : 0] = { blocks: [] }; save(); continue; }
      const n = s.spare.length;
      t.cells = last ? t.cells.slice(0, t.cells.length - n) : t.cells.slice(n);
      t.cells[last ? t.cells.length - 1 : 0] = s.rail;
      t.stations[last ? 1 : 0] = s;
      save();
    }
    if (!s.rail) continue;
    const r = await buildStation(t, s, me);
    save();
    out[name] = r.done && !r.missing.length ? 'pronta' : `${r.done ? 'pronta' : 'falta terminar'}: falta ${r.missing.slice(0, 4).join('; ') || 'conferir'}`;
  }
  return out;
}

// The rails of a line: one powered in every `gap`, each with its redstone torch, as far as she has the gold and the redstone.
const torchBy = (p) => SIDEWAYS.some((d) => bot.blockAt(p.plus(d))?.name === 'redstone_torch');
async function layTrack(t, me, count_ = false) {  // `count_`: only how many powered rails it still wants
  const gap = t.gap || 20;
  const atEnds = t === mine.rail && !count_ ? await stations(t, me) : null;
  const cells = t.cells.map((c) => new Vec3(...c));
  const todo = () => cells.filter((p) => { const b = bot.blockAt(p); return b && !isRailBlock(b); });
  const flat = (i) => t.depth ? i > 1 && i < cells.length - 2 && (cells[i - 1].x === cells[i + 1].x || cells[i - 1].z === cells[i + 1].z) : i > 1 && i < cells.length - 2 && [-1, 1].every((k) => cells[i + k].y === cells[i].y) && (cells[i - 1].x === cells[i + 1].x || cells[i - 1].z === cells[i + 1].z);
  // One in twenty pushes the cart, where she has the gold for it.
  const boost = [];
  for (let i = t.gap ? 2 : 4, run = gap; i < cells.length - (t.gap ? 2 : 3); i++) {
    run += 1 + (t.depth ? 3 * Math.abs(cells[i].y - cells[i - 1].y) : 0);  // a block up takes as much out of the cart as three along
    if (run >= gap && flat(i) || t.depth && bot.blockAt(cells[i])?.name === 'powered_rail') { boost.push(i); run = 0; }
  }
  if (atEnds) for (const i of [cells.length - 4, 3]) if (flat(i) && !boost.some((k) => Math.abs(k - i) < 5)) boost.push(i);  // a push up the ramp, and one after it
  const lacks = boost.filter((i) => { const b = bot.blockAt(cells[i]); return b ? b.name !== 'powered_rail' : !t.done; });
  if (count_) return lacks.length;
  const unlit = cells.filter((p) => bot.blockAt(p)?.name === 'powered_rail' && !torchBy(p) && !endRail(t, p));
  const torches = lacks.length + unlit.length;
  const level_ = (f) => f().catch(async (e) => {  // on a slope there may be no place for the table: at the level start of the line
    check(me);
    if (!t.deep) throw e;
    me.progress = 'indo a um lugar plano para fabricar';
    await toTunnel(t, cells[0], me);
    await walk(new goals.GoalNear(cells[1].x, cells[1].y, cells[1].z, 1), 60000);
    return f();
  });
  const reach = t.deep ? 160 : 64;  // a tunnel ends far from the chests at home
  if (torches) await bring({ powered_rail: lacks.length, redstone_torch: torches }, me, reach);
  if (count('powered_rail') < lacks.length && inStock(/^gold_ingot$/) >= 6 && inStock(/^redstone$/) >= 1) { await bring({ gold_ingot: 6 * Math.ceil((lacks.length - count('powered_rail')) / 6), redstone: 1 + torches, stick: 1 + torches }, me, reach); await level_(() => ops.craft({ item: 'powered_rail', count: lacks.length - count('powered_rail') }, me)).catch(() => check(me)); }
  if ((unlit.length || count('powered_rail')) && count('redstone_torch') < torches) { await bring({ redstone: torches, stick: torches }, me, reach); if (count('redstone')) await ops.craft({ item: 'redstone_torch', count: Math.min(torches, count('redstone')) }, me).catch(() => check(me)); }
  const power = async (p) => { for (const d of SIDEWAYS) { const q = p.plus(d); if (!cells.some((c) => c.x === q.x && c.z === q.z) && empty(bot.blockAt(q)) && solid(bot.blockAt(q.offset(0, -1, 0))) && await place('redstone_torch', q, 'down').catch(() => { check(me); return false; })) return true; } return false; };
  for (const p of unlit) if (count('redstone_torch')) await power(p);
  const fast = new Set(lacks.slice(0, Math.min(count('powered_rail'), count('redstone_torch'))).map((i) => key(cells[i])));
  await castRails(cells.filter((p) => !fast.has(key(p)) && (bot.blockAt(p) ? !isRailBlock(bot.blockAt(p)) : !t.done)).length, me);
  await bring({ cobblestone: 16 }, me);
  let laid = 0;
  const problems = [];
  for (let pass = 0; pass < 2; pass++) for (const [i, p] of cells.entries()) {
    check(me);
    if (endRail(t, p)) continue;
    if (night() && !t.deep) return { laid, unfinished: 'anoiteceu: chame de novo de manhã' };
    me.progress = `trilho: ${i + 1}/${cells.length}`;
    if (!bot.blockAt(p)) await travel(p.x, p.y, p.z, me).catch(() => check(me));
    const b = bot.blockAt(p);
    const kind = fast.has(key(p)) ? 'powered_rail' : 'rail';
    if (!b || (isRailBlock(b) && !(kind === 'powered_rail' && b.name === 'rail'))) continue;
    if (!count(kind)) continue;
    try {
      if (!b.name.endsWith('air')) await dig(b);
      const g = bot.blockAt(p.offset(0, -1, 0));
      if (!fullCube(g)) { if (!empty(g)) await dig(g); await place(count('cobblestone') ? 'cobblestone' : 'dirt', p.offset(0, -1, 0)); }
      if (await place(kind, p, 'down')) laid++;
      if (kind === 'powered_rail') await power(p);
    } catch (e) { check(me); if (problems.length < 4) problems.push(e.message); }
  }
  const left_ = cells.filter((p) => bot.blockAt(p) && !isRailBlock(bot.blockAt(p))).length;
  t.done = !left_;
  save();
  return { finished: !left_, ...(t.to ? { to: t.to } : {}), ...(atEnds && Object.keys(atEnds).length ? { stations: atEnds } : {}), length: cells.length, laid, powered_rails: cells.filter((p) => bot.blockAt(p)?.name === 'powered_rail' && !endRail(t, p)).length, ...(cells.filter((p) => bot.blockAt(p)?.name === 'powered_rail' && !endRail(t, p)).length < boost.length ? { for_more_speed: `${boost.length} powered_rail: 6 gold_ingot, 1 redstone e 1 stick fazem 6; e um redstone_torch para cada` } : {}), ...(left_ ? { missing_rails: left_, note: 'trilho: 6 copper_ingot e 1 stick fazem 16. Junte mais cobre e chame de novo' } : { note: 'para andar nele: rail andar, com um minecart (5 iron_ingot)' }), ...(problems.length ? { problems } : {}) };
}

// ---- a tunnel three wide and three high with a line down the middle: from inside her mine, or through a hill she stands in front of ----
const LONGEST = 120;
// The columns round a cell of it, three by three: not those on a side where the line goes up or down, which are the next cell's.
function round3(t, i) {
  const c = new Vec3(...t.cells[i]);
  const off = [t.cells[i - 1], t.cells[i + 1]].filter((q) => q && q[1] !== c.y).map((q) => [q[0] - c.x, q[2] - c.z]);
  return [0, -1, 1].flatMap((a) => [0, -1, 1].map((b) => [a, b])).filter(([a, b]) => !off.some(([u, v]) => (u && a === u) || (v && b === v))).map(([a, b]) => c.offset(a, 0, b));
}
// The heights to clear in a column of it: one more at the foot of a step, for the head.
function tall(t, i, p) {
  const c = t.cells[i];
  const up = [t.cells[i - 1], t.cells[i + 1]].find((q) => q && q[1] > c[1]);
  return up && (p.x - c[0]) * (up[0] - c[0]) + (p.z - c[2]) * (up[2] - c[2]) === 0 ? [2, 1, 0, 3] : [2, 1, 0];  // the top one last: seen only from below
}
const topAt = (x, z, y) => { for (let k = y + 60; k > y - 20; k--) { const b = bot.blockAt(new Vec3(x, k, z)); if (b && solid(b) && !TREE.test(b.name)) return k; } return null; };
// One with a depth keeps that far under the ground, a step at a time, and at its end climbs out into the open.
function follow(t, i) {
  const [a, b, d, e] = [i - 1, i, i + 1, i + 2].map((k) => t.cells[k]);
  if (!d || t.stepped >= i) return;
  t.stepped = i;
  const line = [a, b, d, e].filter(Boolean);
  if (!line.every((q) => q[0] === line[0][0]) && !line.every((q) => q[2] === line[0][2])) return;  // no rail climbs in a bend
  const end = t.cells[t.cells.length - 1];
  const [here, out] = [topAt(d[0], d[2], b[1]), topAt(end[0], end[2], b[1])];
  if (here === null) return;
  const left = t.cells.length - 1 - i;
  let s = 0;
  if (out !== null && out + 1 - b[1] >= left) { t.climbs = true; if (b[1] > here) { t.cells = t.cells.slice(0, i + 1); return; } s = 1; }  // out already: it ends here
  else if (!(i - (t.step || -9) < 3)) { const gap = here - t.depth - b[1]; s = gap >= 2 ? 1 : gap <= -2 ? -1 : 0; }
  if (!s) return;
  t.step = i;
  for (let k = i + 1; k < t.cells.length; k++) t.cells[k][1] += s;
}
// Down the stairs of her mine to where a tunnel leaves them; a finished one is entered from the nearer end.
async function toTunnel(t, p, me) {
  if (!t.mouth) { if (bot.entity.position.y > p.y + 8) await intoMine(me); return; }
  if (p.distanceTo(bot.entity.position) < 24 && Math.abs(p.y - bot.entity.position.y) < 6) return;
  await outOfMine(me).catch(() => check(me));
  const [m, end] = [t.mouth, t.cells[t.cells.length - 1]].map((c) => new Vec3(...c));
  const q = t.done && end.distanceTo(bot.entity.position) < m.distanceTo(bot.entity.position) ? end : m;
  await travel(q.x, q.y, q.z, me).catch(() => check(me));
}
async function railTunnel({ direction, length, x, z, depth }, me) {
  if (plain(bot.game.dimension) !== 'overworld') throw new Error('só no overworld');
  mine.tunnels = mine.tunnels || [];
  let t = mine.tunnels.find((q) => !q.done);
  const asked = direction || (x !== undefined && z !== undefined && x !== null && z !== null);
  if (!t && !asked && mine.tunnels.length) {
    const did = [];
    for (const q of mine.tunnels) {
      did.push(await mendLine(q, me));
      if (!q.depth) continue;
      const mid = new Vec3(...q.cells[q.cells.length >> 1]);
      if (q.cells.some((c) => !bot.blockAt(new Vec3(...c)))) await toTunnel(q, mid, me);
      const want = await layTrack(q, me, true);
      if (want) { const r = await layTrack(q, me); const left = await layTrack(q, me, true); did.push(`${want - left} powered_rail a mais, para a subida (${r.powered_rails} ao todo)${left ? `; ainda faltam ${left}: 6 gold_ingot, 1 redstone e 1 stick fazem 6, e um redstone_torch para cada` : ''}`); }
    }
    return { mended: did.filter(Boolean).join('; ') || 'inteiro' };
  }
  if (!t && !asked) throw new Error('diga direction (norte, sul, leste, oeste) e length, ou x e z de onde quer chegar');
  if (asked && !(t && t.asked === `${plainly(direction)},${length},${x},${z}`)) {
    const way = direction ? sideOf(direction) : null;
    const deepHere = () => { const at = bot.entity.position.floored(); const top = surface(at.x, at.z, at.y + 40, 70); return top !== null && at.y < top - 5; };
    const hill = () => { const at = bot.entity.position.floored(); return way && [1, 2, 3, 4, 5, 6].some((k) => [0, 1, 2].every((h) => { const b = bot.blockAt(at.offset(way[0] * k, h, way[1] * k)); return solid(b) && NATURAL.has(b.name) && !/_leaves$/.test(b.name); })); };
    const low = Math.floor(clamp(depth, 0, 40, 0));
    let axis = null;
    let mouth = null;
    if (low) {  // from the stairs of the mine, so far under its entrance
      const s = mine.pit?.path?.find((l) => l.what === 'escada' && l.from === `${mine.pit.x},${mine.pit.y},${mine.pit.z}`);
      if (!s || low < 4) throw new Error('com depth (4 a 40) o túnel sai da escada da sua mina: faça uma com mine_trip');
      const [f, to] = [s.from, s.to].map((q) => new Vec3(...q.split(',').map(Number)));
      if (f.y - to.y < low) throw new Error(`a escada da entrada só desce ${f.y - to.y} blocos: depth até aí`);
      axis = [Math.sign(to.x - f.x), Math.sign(to.z - f.z)];
      const p = f.offset(axis[0] * low, -low, axis[1] * low);
      mouth = [f.x, f.y, f.z];
      if (p.distanceTo(bot.entity.position) > 3) {
        await outOfMine(me).catch(() => check(me));
        await travel(f.x, f.y, f.z, me);
        await walk(new goals.GoalBlock(p.x, p.y, p.z), 60000);
      }
    } else if (!deepHere() && !hill() && !(await intoMine(me))) throw new Error('um túnel sai de dentro da sua mina (faça uma com mine_trip) ou de frente para um morro, virada para direction');
    const at = bot.entity.position.floored();
    const legs = way ? [[way, Math.floor(clamp(length, 6, LONGEST, 32))]] : [[[Math.sign(+x - at.x), 0], Math.abs(Math.floor(+x) - at.x)], [[0, Math.sign(+z - at.z)], Math.abs(Math.floor(+z) - at.z)]].sort((a, b) => b[1] - a[1]).filter(([, n]) => n > 2);
    if (axis && legs[0] && Math.abs(legs[0][0][0]) === Math.abs(axis[0]) && Math.abs(legs[0][0][1]) === Math.abs(axis[1])) { if (legs.length < 2) throw new Error('nessa direção ele correria em cima da escada da mina: escolha x e z mais para o lado'); legs.reverse(); }
    const most = low ? 2 * LONGEST : LONGEST;
    if (!legs.length || legs.reduce((n, [, k]) => n + k, 0) > most) throw new Error(`até ${most} blocos por túnel, e pelo menos 6`);
    if (low && legs[legs.length - 1][1] < low + 6) throw new Error(`o fim do túnel sobe até o chão: o último trecho reto precisa de pelo menos ${low + 6} blocos, e aqui tem ${legs[legs.length - 1][1]}`);
    const cells = [];
    let c = at;
    for (const [d, n] of legs) for (let i = 0; i < n; i++) { c = c.offset(d[0], 0, d[1]); cells.push([c.x, c.y, c.z]); }
    cells.shift();
    t = { asked: `${plainly(direction)},${length},${x},${z}`, cells, dug: 0, gap: 12, deep: true, done: false, ...(low ? { depth: low, mouth } : {}) };
    mine.tunnels.push(t);
    save();
  }
  const found = {};
  let stop = '';
  const first = new Vec3(...t.cells[Math.max(0, t.dug - 1)]);
  if (t.dug < t.cells.length && first.distanceTo(bot.entity.position) > 6) { await toTunnel(t, first, me); await walk(new goals.GoalNear(first.x, first.y, first.z, 2), 90000).catch(() => check(me)); }
  while (t.dug < t.cells.length && !stop) {
    check(me);
    await upkeep();
    stop = enough();
    if (stop) break;
    if (t.depth) follow(t, t.dug);
    const c = new Vec3(...t.cells[t.dug]);
    const under = t.depth && (topAt(c.x, c.z, c.y) ?? c.y) - c.y >= 6;  // the other one's land is on top: down here it is only rock
    const land = whereIn(c);
    if (land === 'vizinha' ? !under : land || (!under && nextDoor(c, 1) && c.y > 55)) { stop = 'à frente fica uma casa ou horta: mude a direção'; break; }
    const columns = round3(t, t.dug);  // all around the middle: a bend comes out as wide as the rest
    if (columns.some((p) => [0, 1, 2].some((h) => risky(p.offset(0, h, 0))) || /^(lava|water)$/.test(bot.blockAt(p.offset(0, -1, 0))?.name || ''))) { stop = 'água ou lava logo à frente'; break; }
    try {
      for (let again = 0; again < 12; again++) {  // gravel comes down as it is dug
        const left = columns.flatMap((p) => tall(t, t.dug, p).map((h) => p.offset(0, h, 0))).filter((p) => bot.blockAt(p)?.boundingBox !== 'empty');
        if (!left.length) break;
        for (const p of left) { const b = bot.blockAt(p); if (!mayDig(b) && b.boundingBox !== 'empty') throw new Error(`${b.name} no caminho não é seu`); if (b.boundingBox !== 'empty') await dig(b); }
        await sleep(120);
      }
      for (const p of columns) if (!solid(bot.blockAt(p.offset(0, -1, 0)))) {  // over a cave it is a bridge
        const fill = ['cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'dirt'].find((n) => count(n));
        if (!fill) throw new Error('faltou pedra para o chão do túnel');
        await place(fill, p.offset(0, -1, 0)).catch(() => check(me));
      }
      await walk(new goals.GoalBlock(c.x, c.y, c.z), 8000);
      for (const p of columns) for (const h of [0, 1, 2]) await vein(p.offset(0, h, 0), me, found);
    } catch (e) { check(me); stop = e.message; break; }
    if (t.dug % 7 === 3 && count('torch')) {
      const [a, b] = [new Vec3(...t.cells[Math.max(0, t.dug - 1)]), c];
      const side = a.x === b.x ? new Vec3(1, 1, 0) : new Vec3(0, 1, 1);
      await place('torch', a.plus(side)).catch(() => check(me));
    }
    t.dug++;
    if (t.dug % 5 === 0) { save(); await pickUp(5, me); }
    me.progress = `túnel 3x3: ${t.dug}/${t.cells.length} ${JSON.stringify(found)}`;
  }
  if (/água|lava|casa|não é seu/.test(stop) && t.dug >= 6) { t.cells = t.cells.slice(0, t.dug); t.short = stop; stop = ''; }  // it ends here, and still gets its rails
  else if (/água|lava|casa|não é seu/.test(stop)) mine.tunnels = mine.tunnels.filter((q) => q !== t);
  save();
  await pickUp(6, me);
  const extra = Object.keys(found).length ? { ores: found } : {};
  if (stop) return { finished: false, dug: `${t.dug}/${t.cells.length}`, stopped: stop, ...extra, note: /água|lava|casa|não é seu/.test(stop) ? 'por aqui não dá: peça outro túnel noutra direção; este fica até onde foi' : 'resolva isso e chame rail_tunnel sem nada: continua daqui' };
  const laid = await layTrack(t, me);
  return { ...laid, ...(t.short ? { ended_early: t.short } : {}), tunnel: `3x3, ${t.cells.length} de comprimento, de ${key(new Vec3(...t.cells[0]))} a ${key(new Vec3(...t.cells[t.cells.length - 1]))}`, ...extra };
}
// What time, creepers and falling gravel did to a line: rails gone, torches out, blocks in the way, holes in the floor.
function lineWear(t, from = 0, to = 1e9) {
  const w = { far: 0, rails: 0, unlit: 0, fill: [], holes: [], lamps: [], wet: 0 };
  const seen = new Set();
  const cells = (t.deep ? t.cells.slice(0, t.dug) : t.cells).map((c) => new Vec3(...c));
  cells.forEach((c, i) => {
    if (i < from || i >= to) return;
    const b = bot.blockAt(c);
    if (!b) { w.far++; return; }
    if (!isRailBlock(b)) w.rails++; else if (b.name === 'powered_rail' && !torchBy(c) && !endRail(t, c)) w.unlit++;
    if (!t.deep) return;
    for (const p of round3(t, i)) {
      if (seen.has(key(p))) continue;
      seen.add(key(p));
      for (const h of [2, 1, 0]) { const q = bot.blockAt(p.offset(0, h, 0)); if (q && q.boundingBox !== 'empty' && NATURAL.has(q.name) && mayDig(q)) w.fill.push(q.position); if (/^(water|lava)$/.test(q?.name || '')) w.wet++; }
      const g = bot.blockAt(p.offset(0, -1, 0));
      if (g && !solid(g)) w.holes.push(g.position);
    }
    if (i % 7 === 3) { const a = cells[i - 1]; const q = a.plus(a.x === c.x ? new Vec3(1, 1, 0) : new Vec3(0, 1, 1)); if (!/torch$/.test(bot.blockAt(q)?.name || '')) w.lamps.push(q); }
  });
  return w;
}
async function mendLine(t, me) {
  if (t === mine.rail && !t.stations) { const r = await layTrack(t, me); return `estações: ${Object.values(r.stations || {}).join(', ')}`; }
  const cells = (t.deep ? t.cells.slice(0, t.dug) : t.cells).map((c) => new Vec3(...c));
  const LEG = 24;
  const off = (w) => w.rails + w.unlit + w.fill.length + w.holes.length + w.lamps.length;
  if (lineWear(t).far && t.seen > bot.time.day - 3 && !off(lineWear(t))) return '';  // the whole of it is walked every third day
  const did = { cleared: 0, floor: 0, torches: 0 };
  let wet = 0;
  let rails = false;
  for (let i = 0; i < cells.length; i += LEG) {
    check(me);
    let w = lineWear(t, i, i + LEG);
    if (!w.far && !off(w) && !(t === mine.rail && t.stations?.some((k) => k?.blocks && stationWear(k).length))) continue;
    const mid = cells[Math.min(i + (LEG >> 1), cells.length - 1)];
    me.progress = `${t.deep ? 'túnel' : 'trilho'}: conferindo ${i}/${cells.length}`;
    if (w.lamps.length > count('torch')) await bring({ torch: w.lamps.length }, me);
    if (w.holes.length > count('cobblestone')) await bring({ cobblestone: w.holes.length }, me);
    if (t.deep) {
      const gate = cells[i];
      await toTunnel(t, gate, me);  // by the near end of the leg: past a fall of gravel there is no way yet
      if (mid.distanceTo(bot.entity.position) > 12) await walk(new goals.GoalNear(gate.x, gate.y, gate.z, 3), 90000);
    } else if (mid.distanceTo(bot.entity.position) > 20) await travel(mid.x, mid.y, mid.z, me);
    w = lineWear(t, i, i + LEG);
    for (let again = 0; again < 8 && w.fill.length; again++) {
      for (const p of w.fill) { const b = bot.blockAt(p); if (b.boundingBox !== 'empty') await dig(b).then(() => did.cleared++, () => check(me)); }
      await sleep(150);
      w = lineWear(t, i, i + LEG);
    }
    for (const p of w.holes) { const n = ['cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'dirt'].find((k) => count(k)); if (n && await place(n, p).catch(() => { check(me); return false; })) did.floor++; }
    for (const p of w.lamps) if (count('torch') && await place('torch', p).catch(() => { check(me); return false; })) did.torches++;
    wet += w.wet;
    rails = rails || w.rails > 0 || w.unlit > 0;
    if (t === mine.rail && t.stations?.some((k) => k?.blocks && stationWear(k).length)) rails = true;
    await pickUp(5, me);
  }
  const r = rails ? await layTrack(t, me) : null;
  t.seen = bot.time.day;
  save();
  return [did.cleared && `${did.cleared} blocos tirados da passagem`, did.floor && `${did.floor} no chão`, did.torches && `${did.torches} tochas`, r && `${r.laid} trilhos repostos${r.finished ? '' : ', ainda falta'}`, wet && 'tem água ou lava dentro'].filter(Boolean).join(', ');
}
const allTracks = () => [mine.rail, ...(mine.tunnels || []).filter((t) => t.dug)].filter(Boolean);

async function rideCart(me) {
  if (!allTracks().length) throw new Error('você ainda não tem trilho: rail construir');
  if (mine.train) { const line = trainTrack().cells.map((c) => new Vec3(...c)); if (await findTrain(line, me)) return rideTrain(line, me); }
  const near_ = (t) => Math.min(...[t.cells[0], t.cells[t.cells.length - 1]].map((c) => new Vec3(...c).distanceTo(bot.entity.position)));
  const track = allTracks().sort((a, b) => near_(a) - near_(b))[0];
  await bring({ minecart: 1 }, me);
  if (!count('minecart')) { await bring({ iron_ingot: 5 }, me); await ops.craft({ item: 'minecart', count: 1 }, me).catch(() => { check(me); throw new Error('falta um minecart: 5 iron_ingot'); }); }
  const cells = track.cells.map((c) => new Vec3(...c));
  const at = bot.entity.position;
  if (cells[cells.length - 1].distanceTo(at) < cells[0].distanceTo(at)) cells.reverse();
  // She gets on from the end of the line: a cart she bumps into rolls away from her, and so along it.
  const depot = (track.stations || []).find((s) => s?.rail && s.rail.join() === key(cells[0]) && /_button$/.test(bot.blockAt(new Vec3(...s.button))?.name || '') && bot.blockAt(cells[0])?.name === 'powered_rail');
  const goal = !!(track.stations || []).find((s) => s?.rail && s.rail.join() === key(cells[cells.length - 1]));
  const from = depot ? cells[0] : cells[2];
  const foot = depot ? new Vec3(...depot.stand) : cells[0];
  await travel(foot.x, foot.y, foot.z, me);
  await stand(foot, me);
  if (!isRailBlock(bot.blockAt(from))) throw new Error('falta trilho no começo da linha: rail construir');
  await near(from);
  await bot.equip(itemNamed('minecart'), 'hand');
  await bot.activateBlock(bot.blockAt(from), new Vec3(0, 1, 0));
  await sleep(500);
  const cart = () => bot.nearestEntity((e) => e.name === 'minecart' && e.position.distanceTo(bot.entity.position) < 6);
  const c = cart();
  if (!c) throw new Error('o minecart não ficou no trilho');
  await emptyHand();
  bot.clearControlStates();
  await bot.activateEntityAt(c, c.position.offset(0, 0.4, 0));
  for (let i = 0; i < 15 && !bot.vehicle; i++) await sleep(100);
  const started = bot.entity.position.clone();
  let last = started;
  try {
    if (!bot.vehicle) throw new Error('não consegui sentar no minecart');
    if (depot) await bot.activateBlock(bot.blockAt(new Vec3(...depot.button))).catch(() => {});
    bot.physicsEnabled = false;
    for (let k = 0, idle = 0; k < 240 && bot.vehicle && idle < 24; k++) {
      check(me);
      me.progress = 'andando de minecart';
      const here = (bot.vehicle.position || bot.entity.position).clone();
      const i = cells.reduce((b, q, n) => (q.distanceTo(here) < cells[b].distanceTo(here) ? n : b), 0);
      if (goal ? i >= cells.length - 1 && here.distanceTo(cells[i].offset(0.5, 0, 0.5)) < 0.8 : i >= cells.length - 2) break;
      const to = cells[Math.min(i + 2, cells.length - 1)];
      const yaw = Math.atan2(-(to.x + 0.5 - here.x), -(to.z + 0.5 - here.z));
      await bot.look(yaw, 0, true);
      bot._client.write('look', { yaw: 180 - (yaw * 180) / Math.PI, pitch: 0, flags: { onGround: true, hasHorizontalCollision: false } });
      bot._client.write('player_input', { inputs: { forward: true, backward: false, left: false, right: false, jump: false, shift: false, sprint: false } });
      await sleep(250);
      const now = (bot.vehicle?.position || bot.entity.position).clone();
      idle = now.distanceTo(last) < 0.05 ? idle + 1 : 0;
      last = now;
    }
  } finally { await getOff(); }
  const c2 = cart();
  if (c2) { await walk(new goals.GoalNear(c2.position.x, c2.position.y, c2.position.z, 2), 8000).catch(() => check(me)); for (let i = 0; i < 12 && c2.isValid; i++) { await bot.lookAt(c2.position.offset(0, 0.3, 0), true); bot.attack(c2); await sleep(250); } await sleep(500); await pickUp(5, me); }
  const short_ = last.distanceTo(cells[cells.length - 1]) > 4;
  return { rode: Math.round(started.distanceTo(last)), at: short(bot.entity.position), minecart_back: !!count('minecart'), ...(short_ ? { stopped_halfway: 'o carrinho perdeu força: faltam powered_rail no meio da linha (6 gold_ingot, 1 redstone e 1 stick fazem 6, e um redstone_torch para cada). Com eles, ' + (track.deep ? 'rail_tunnel sem nada' : 'rail construir sem x e z') + ' põe no lugar' } : {}) };
}

// ---- a train of the CartTrain plugin: a furnace cart, a chest cart with coal and seats, linked with chains. It stays on the line ----
const CARTS = /^(furnace_minecart|chest_minecart|minecart)$/;
const lineCarts = (cells, r = 48) => Object.values(bot.entities).filter((e) => CARTS.test(e.name || '') && e.position.distanceTo(bot.entity.position) < r && cells.some((c) => Math.hypot(c.x + 0.5 - e.position.x, c.z + 0.5 - e.position.z) < 1.2 && Math.abs(c.y - e.position.y) < 1.6));
const cartsOn = (cells, name) => lineCarts(cells).filter((e) => e.name === name);
// A place beside the line from where she reaches p, off the rails: a cart she touches rolls away.
async function besideLine(cells, p, me) {
  const on = new Set(cells.map((c) => `${c.x},${c.z}`));
  const free = (q) => !on.has(`${q.x},${q.z}`) && empty(bot.blockAt(q)) && empty(bot.blockAt(q.offset(0, 1, 0))) && solid(bot.blockAt(q.offset(0, -1, 0)));
  const spots = [];
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (const y of [0, 1, -1]) { const q = p.offset(x, y, z); if (Math.abs(x) + Math.abs(z) && free(q)) spots.push(q); }
  spots.sort((a, b) => a.distanceTo(p) - b.distanceTo(p) || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
  if (p.distanceTo(bot.entity.position) > 10) await travel(p.x, p.y, p.z, me).catch(() => check(me));
  for (const q of spots.slice(0, 4)) { await stand(q, me); if (Math.hypot(q.x + 0.5 - bot.entity.position.x, q.z + 0.5 - bot.entity.position.z) < 0.7) return; }
  throw new Error('não achei onde ficar de pé ao lado do trilho');
}
async function madeFor(name, n, parts, me) {
  await bring({ [name]: n }, me);
  if (count(name) >= n) return;
  if (parts) await parts(n - count(name));
  await ops.craft({ item: name, count: n - count(name) }, me).catch((e) => { check(me); if (count(name) < n) throw new Error(`para o trem falta ${n - count(name)} ${name}: ${e.message}`); });
}
const touchCart = (e) => bot.activateEntityAt(e, e.position.offset(0, 0.4, 0));  // the game takes only the click that says where on the cart
async function openCart(e) {
  const opened = new Promise((ok, no) => { const t = setTimeout(() => no(new Error('o carrinho com baú não abriu')), 5000); bot.once('windowOpen', (w) => { clearTimeout(t); ok(w); }); });
  await touchCart(e);
  return opened;
}
async function buildTrain(track, seats, me) {
  const cells = track.cells.map((c) => new Vec3(...c));
  const at = bot.entity.position;
  if (cells[cells.length - 1].distanceTo(at) < cells[0].distanceTo(at)) cells.reverse();
  const n = seats + 2;
  if (cells.length < n * 2 + 4) throw new Error(`a linha é curta para um trem de ${n} carrinhos`);
  me.progress = 'juntando as peças do trem';
  const have = (name) => count(name) + inChests(name, 64);
  const fuel = ['coal', 'charcoal'].find((k) => have(k) >= 4);
  if (!fuel) throw new Error('para o trem falta carvão: pelo menos 4 coal ou charcoal');
  const carts = seats + (have('furnace_minecart') ? 0 : 1) + (have('chest_minecart') ? 0 : 1);
  await madeFor('minecart', carts, (k) => bring({ iron_ingot: 5 * k }, me), me);
  if (!have('furnace_minecart')) await madeFor('furnace', 1, null, me);
  await madeFor('furnace_minecart', 1, null, me);
  if (!have('chest_minecart')) await madeFor('chest', 1, null, me);
  await madeFor('chest_minecart', 1, null, me);
  const chain = ['iron_chain', 'copper_chain'].find((k) => count(k) >= n - 1 || have(k) >= n - 1) || 'iron_chain';
  await madeFor(chain, n - 1, async (k) => { await bring({ iron_ingot: k + Math.ceil((2 * k) / 9), iron_nugget: 2 * k }, me); if (count('iron_nugget') < 2 * k) await ops.craft({ item: 'iron_nugget', count: 2 * k - count('iron_nugget') }, me).catch(() => check(me)); }, me);
  await bring({ [fuel]: Math.min(32, have(fuel)) }, me);
  // Near the end she is at, on straight plain rail, the furnace ahead and the seats behind.
  await besideLine(cells, cells[4], me);
  const straight = (i) => i > 1 && i < cells.length - 2 && bot.blockAt(cells[i])?.name === 'rail' && [-1, 1].every((k) => cells[i + k].y === cells[i].y) && (cells[i - 1].x === cells[i + 1].x || cells[i - 1].z === cells[i + 1].z) && cells[i - 1].y === cells[i].y;
  let spots = null;
  for (let i = 2; i < Math.min(24, cells.length - 4) && !spots; i++) {
    const s = [];
    for (let k = i; k < cells.length - 3 && s.length < n && (!s.length || k - s[s.length - 1] < 4); k++) if (straight(k) && (!s.length || k - s[s.length - 1] > 1)) s.push(k);
    if (s.length === n) spots = s;
  }
  if (!spots) throw new Error('não achei um pedaço reto da linha para montar o trem');
  const names = [...Array(seats).fill('minecart'), 'chest_minecart', 'furnace_minecart'];
  const made = [];
  try {
    for (const [k, i] of spots.entries()) {
      check(me);
      me.progress = `trem: carrinho ${k + 1}/${n}`;
      const p = cells[i];
      const before = new Set(lineCarts(cells).map((e) => e.id));
      await besideLine(cells, p, me);
      await bot.equip(itemNamed(names[k]), 'hand');
      await bot.lookAt(p.offset(0.5, 0.1, 0.5), true);
      await bot.activateBlock(bot.blockAt(p), new Vec3(0, 1, 0));
      let e = null;
      for (let t = 0; t < 15 && !e; t++) { await sleep(100); e = lineCarts(cells).find((q) => !before.has(q.id) && q.name === names[k]); }
      if (!e) throw new Error(`o ${names[k]} não ficou no trilho`);
      made.push(e);
      if (!k) continue;
      for (let t = 0; t < 3; t++) {
        const chains = count(chain);
        await bot.equip(itemNamed(chain), 'hand');
        for (const q of [made[k - 1], e]) { await bot.lookAt(q.position.offset(0, 0.4, 0), true); await touchCart(q); await sleep(350); }
        await sleep(300);
        if (count(chain) < chains) break;
        if (t === 2) throw new Error('a corrente não ligou os carrinhos');
      }
    }
    const tender = made[seats];
    await emptyHand();
    await besideLine(cells, tender.position.floored(), me);
    const box = await openCart(tender);
    try { for (const i of slotsOf(box).filter((q) => q && idOf(q) === fuel && q.slot >= box.inventoryStart)) await click(i.slot, 0, 1); } finally { bot.closeWindow(box); await sleep(200); }
  } catch (e) {  // nothing of a half made train stays on the line
    for (const c of made) await breakCart(c, cells).catch(() => {});
    await pickUp(6, me).catch(() => {});
    throw e;
  }
  mine.train = { at: short(made[seats].position), seats };
  save();
  return { built: `${n} carrinhos: fornalha, baú com carvão e ${seats} para sentar`, note: 'rail andar leva você nele; quem quiser senta num carrinho livre. O trem fica na linha: carvão, ponha no baú dele' };
}
async function breakCart(c, cells) {
  for (let i = 0; i < 20 && c.isValid; i++) {
    if (c.position.distanceTo(bot.entity.position) > 3.5) await walk(new goals.GoalNear(c.position.x, c.position.y, c.position.z, 2), 8000).catch(() => {});
    await bot.lookAt(c.position.offset(0, 0.3, 0), true); bot.attack(c); await sleep(300);
  }
}
const trainAt = () => { const a = mine.train?.at; return a ? new Vec3(a.x ?? a[0], a.y ?? a[1], a.z ?? a[2]) : null; };
async function findTrain(cells, me) {
  if (!mine.train) return null;
  const p = trainAt();
  if (p && p.distanceTo(bot.entity.position) > 12) await travel(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), me).catch(() => check(me));
  await sleep(500);
  const engine = cartsOn(cells, 'furnace_minecart')[0];
  if (!engine) { mine.train = null; save(); return null; }
  return engine;
}
async function takeTrain(cells, me) {
  if (!await findTrain(cells, me)) return 0;
  const all_ = lineCarts(cells, 24);
  for (const c of all_) { check(me); await besideLine(cells, c.position.floored(), me).catch(() => check(me)); await breakCart(c, cells); await pickUp(5, me); }
  mine.train = null;
  save();
  return all_.length;
}
const trainTrack = () => { const p = trainAt(); return allTracks().sort((a, b) => { const d = (t) => Math.min(...t.cells.map((c) => new Vec3(...c).distanceTo(p))); return d(a) - d(b); })[0]; };
async function trainWork(seats, me) {
  if (!HAS('carttrain')) throw new Error('este servidor não tem trens');
  const lines = allTracks();
  if (!lines.length) throw new Error('você ainda não tem trilho: rail construir');
  if (mine.train && await findTrain(trainTrack().cells.map((c) => new Vec3(...c)), me)) throw new Error(`você já tem um trem na linha, em ${Object.values(short(bot.entity.position)).join(' ')}: rail andar leva você nele`);
  const away = (t) => Math.min(...[t.cells[0], t.cells[t.cells.length - 1]].map((c) => new Vec3(...c).distanceTo(bot.entity.position)));
  return buildTrain(lines.sort((a, b) => away(a) - away(b))[0], Math.floor(clamp(seats, 1, 6, 2)), me);
}
async function rideTrain(cells, me) {
  const seat = cartsOn(cells, 'minecart').sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position)).find((e) => !Object.values(bot.entities).some((q) => q.type === 'player' && q !== bot.entity && q.position.distanceTo(e.position) < 0.9));
  if (!seat) throw new Error('o trem está sem lugar livre para sentar');
  const spotOf = (v) => cells.reduce((b, q, n) => (q.offset(0.5, 0, 0.5).distanceTo(v) < cells[b].offset(0.5, 0, 0.5).distanceTo(v) ? n : b), 0);
  if (spotOf(seat.position) > cells.length / 2) cells = [...cells].reverse();
  await besideLine(cells, seat.position.floored(), me);
  await emptyHand();
  bot.clearControlStates();
  await bot.activateEntityAt(seat, seat.position.offset(0, 0.4, 0));
  for (let i = 0; i < 15 && !bot.vehicle; i++) await sleep(100);
  const keys = (forward, backward) => bot._client.write('player_input', { inputs: { forward, backward, left: false, right: false, jump: false, shift: false, sprint: false } });
  const where = () => (bot.vehicle?.position || bot.entity.position).clone();
  const from = where();
  let far = spotOf(from);
  const began = Date.now();
  try {
    if (!bot.vehicle) throw new Error('não consegui sentar no trem');
    bot.physicsEnabled = false;
    let last = from;
    let still = 0;
    let turns = 0;
    let down = false;
    while (bot.vehicle && Date.now() - began < 120000) {
      check(me);
      me.progress = 'andando de trem';
      const here = where();
      const i = spotOf(here);
      const to = cells[Math.min(i + 2, cells.length - 1)];
      const back = cells[Math.max(0, Math.min(i, cells.length - 3))];
      const yaw = Math.atan2(-(to.x - back.x), -(to.z - back.z));
      bot._client.write('look', { yaw: 180 - (yaw * 180) / Math.PI, pitch: 0, flags: { onGround: true, hasHorizontalCollision: false } });
      if (!down) { await sleep(150); keys(true, false); down = true; }  // the train goes the way she looks when W goes down
      if (i < far - 2 && turns < 2) {  // the wrong way: stop, and off again
        turns++;
        keys(false, true);
        for (let k = 0; k < 40; k++) { const a = where(); await sleep(250); if (where().distanceTo(a) < 0.02) break; }
        keys(false, false); down = false; far = spotOf(where()); continue;
      }
      far = Math.max(far, i);
      await sleep(250);
      const now = where();
      still = now.distanceTo(last) < 0.03 ? still + 1 : 0;
      last = now;
      if (still >= (last.distanceTo(from) > 3 ? 6 : 24)) break;
    }
    keys(false, true);  // S puts the furnace out
    await sleep(600);
    keys(false, false);
  } finally { await getOff(); }
  const end = bot.entity.position.clone();
  const engine = cartsOn(cells, 'furnace_minecart')[0];
  if (engine) { mine.train.at = short(engine.position); save(); }
  const rode = Math.round(end.distanceTo(from));
  if (rode < 3) throw new Error('o trem não saiu do lugar: confira se há carvão no carrinho com baú e se o trilho está livre');
  return { rode, by: 'trem', at: short(end), ...(far < cells.length - 14 ? { stopped_halfway: 'parou antes do fim: pode ter acabado o carvão, ou há um powered_rail apagado ou outro trem na frente' } : {}) };
}

// ---- models to look at before a free build: whole small drawings in the letters of build_plan, to copy, stretch and dress up ----
function sketch(w, d, h, draw) {
  const g = Array.from({ length: h }, () => Array.from({ length: d }, () => Array(w).fill('.')));
  const set = (x, y, z, c) => { if (g[y]?.[z]?.[x] !== undefined) g[y][z][x] = c; };
  const box = (x1, y1, z1, x2, y2, z2, c) => { for (let y = y1; y <= y2; y++) for (let z = z1; z <= z2; z++) for (let x = x1; x <= x2; x++) set(x, y, z, c); };
  const ring = (x1, z1, x2, z2, y1, y2, c) => { for (let y = y1; y <= y2; y++) for (let z = z1; z <= z2; z++) for (let x = x1; x <= x2; x++) if (x === x1 || x === x2 || z === z1 || z === z2) set(x, y, z, c); };
  draw({ set, box, ring });
  return g.map((l) => l.map((r) => r.join('')));
}
const MODELS = {
  ponte: { about: 'ponte de pedra com arco baixo, guarda-corpo e lanternas; estique repetindo as colunas do meio', legend: { S: 'stone_bricks', L: 'stone_brick_slab', W: 'stone_brick_wall', i: 'lantern' }, size: [13, 5, 4],
    draw: ({ set, box }) => { box(0, 0, 0, 12, 0, 4, '.'); box(0, 0, 0, 1, 0, 4, 'S'); box(11, 0, 0, 12, 0, 4, 'S'); box(2, 0, 1, 2, 0, 3, 'L'); box(10, 0, 1, 10, 0, 3, 'L'); box(2, 0, 0, 10, 0, 0, 'S'); box(2, 0, 4, 10, 0, 4, 'S'); box(3, 0, 1, 9, 0, 3, 'S'); for (const z of [0, 4]) { for (let x = 0; x < 13; x++) set(x, 1, z, 'W'); for (const x of [0, 6, 12]) { set(x, 2, z, 'W'); set(x, 3, z, 'i'); } } } },
  torre: { about: 'torre de vigia com escada por dentro, dois pisos, janelas e ameias no topo', legend: { S: 'stone_bricks', C: 'cobblestone', P: 'spruce_planks', H: 'ladder', D: 'spruce_door', G: 'glass_pane', W: 'cobblestone_wall', i: 'lantern' }, size: [7, 7, 15],
    draw: ({ set, box, ring }) => { box(0, 0, 0, 6, 0, 6, 'C'); ring(0, 0, 6, 6, 1, 11, 'S'); box(1, 1, 1, 5, 11, 5, ' '); for (const [x, z] of [[0, 0], [6, 0], [0, 6], [6, 6]]) box(x, 1, z, x, 11, z, 'C'); for (const y of [5, 9]) box(1, y, 1, 5, y, 5, 'P'); box(0, 12, 0, 6, 12, 6, 'P'); ring(0, 0, 6, 6, 13, 13, 'S'); for (let k = 0; k < 7; k += 2) for (const [x, z] of [[k, 0], [k, 6], [0, k], [6, k]]) set(x, 14, z, 'W'); for (let y = 1; y <= 12; y++) set(5, y, 3, 'H'); set(3, 1, 6, 'D'); set(3, 2, 6, 'D'); for (const y of [3, 7, 10]) { set(3, y, 0, 'G'); set(0, y, 3, 'G'); } set(3, 7, 6, 'G'); for (const y of [1, 6, 10]) set(1, y, 1, 'i'); set(1, 13, 1, 'i'); set(5, 13, 5, 'i'); } },
  farol: { about: 'farol branco e vermelho com escada dentro e luz forte no alto; bom na beira da água', legend: { B: 'white_concrete', R: 'red_concrete', S: 'stone_bricks', H: 'ladder', G: 'glass', L: 'sea_lantern', D: 'oak_door', K: 'stone_brick_slab', W: 'stone_brick_wall' }, size: [7, 7, 17],
    draw: ({ set, box, ring }) => { const round = (y, r, c) => { for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) { const q = Math.hypot(x - 3, z - 3); if (q <= r && q > r - 1.15) set(x, y, z, c); else if (q <= r) set(x, y, z, ' '); } }; box(0, 0, 0, 6, 0, 6, 'S'); for (let y = 1; y <= 12; y++) round(y, y < 7 ? 3.2 : 2.3, Math.floor((y - 1) / 3) % 2 ? 'R' : 'B'); for (let y = 1; y <= 12; y++) set(3, y, 1, y < 7 ? 'S' : y % 2 ? 'B' : 'R'); for (let y = 1; y <= 13; y++) set(3, y, 2, 'H'); ring(0, 0, 6, 6, 13, 13, 'K'); box(1, 13, 1, 5, 13, 5, 'S'); set(3, 13, 2, 'H'); ring(1, 1, 5, 5, 14, 15, 'G'); box(2, 14, 2, 4, 15, 4, ' '); set(3, 14, 4, 'L'); set(3, 15, 4, 'L'); box(1, 16, 1, 5, 16, 5, 'R'); set(3, 1, 6, 'D'); set(3, 2, 6, 'D'); } },
  poco: { about: 'poço com telhadinho e lanterna para enfeitar em cima de uma fonte infinita: faça antes o 2x2 de água com water_well e desenhe em volta, sem mexer na água', legend: { C: 'cobblestone', W: 'cobblestone_wall', F: 'oak_fence', P: 'oak_planks', L: 'oak_slab', i: 'lantern' }, size: [6, 6, 6],
    draw: ({ set, box, ring }) => { ring(0, 0, 5, 5, 0, 0, 'C'); ring(1, 1, 4, 4, 0, 0, 'C'); ring(1, 1, 4, 4, 1, 1, 'W'); set(2, 1, 4, ' '); set(3, 1, 4, ' '); for (const [x, z] of [[1, 1], [4, 1], [1, 4], [4, 4]]) box(x, 1, z, x, 3, z, 'F'); box(1, 4, 1, 4, 4, 4, 'P'); ring(0, 0, 5, 5, 4, 4, 'L'); box(2, 5, 2, 3, 5, 3, 'L'); set(1, 1, 5, 'i'); } },
  fonte: { about: 'fonte de praça: bacia de 7x7 com coluna no meio; a água vai depois com water no alto da coluna', legend: { S: 'stone_bricks', K: 'stone_brick_slab', Q: 'chiseled_stone_bricks', i: 'lantern' }, size: [7, 7, 5],
    draw: ({ set, box, ring }) => { box(0, 0, 0, 6, 0, 6, 'S'); ring(0, 0, 6, 6, 1, 1, 'S'); box(1, 1, 1, 5, 1, 5, ' '); box(3, 1, 3, 3, 3, 3, 'Q'); for (const [x, z] of [[0, 0], [6, 0], [0, 6], [6, 6]]) set(x, 2, z, 'i'); } },
  coreto: { about: 'coreto de jardim aberto, com colunas, meio-muro e telhado em pirâmide', legend: { S: 'stone_bricks', O: 'oak_log', F: 'oak_fence', P: 'oak_planks', L: 'oak_slab', i: 'lantern' }, size: [9, 9, 9],
    draw: ({ set, box, ring }) => { box(1, 0, 1, 7, 0, 7, 'S'); for (const [x, z] of [[1, 1], [7, 1], [1, 7], [7, 7], [1, 4], [7, 4]]) box(x, 1, z, x, 4, z, 'O'); for (let k = 2; k < 7; k++) if (k !== 4) { set(1, 1, k, 'F'); set(7, 1, k, 'F'); set(k, 1, 1, 'F'); } set(4, 1, 1, 'F'); ring(0, 0, 8, 8, 5, 5, 'L'); ring(1, 1, 7, 7, 5, 5, 'P'); ring(2, 2, 6, 6, 6, 6, 'P'); ring(3, 3, 5, 5, 7, 7, 'P'); set(4, 8, 4, 'L'); set(4, 7, 4, 'P'); set(4, 6, 4, 'i'); } },
  estabulo: { about: 'estábulo com três baias abertas na frente, feno e telhado inclinado', legend: { O: 'spruce_log', P: 'spruce_planks', F: 'spruce_fence', H: 'hay_block', L: 'spruce_slab', G: 'coarse_dirt', i: 'lantern' }, size: [13, 7, 7],
    draw: ({ set, box }) => { box(0, 0, 1, 12, 0, 5, 'G'); box(0, 1, 1, 12, 3, 1, 'P'); box(0, 1, 1, 0, 3, 5, 'P'); box(12, 1, 1, 12, 3, 5, 'P'); for (const x of [0, 4, 8, 12]) { box(x, 1, 5, x, 4, 5, 'O'); box(x, 1, 1, x, 4, 1, 'O'); } for (const x of [4, 8]) box(x, 1, 2, x, 1, 4, 'F'); for (const x of [1, 5, 9]) { set(x, 1, 2, 'H'); set(x + 1, 1, 5, 'F'); set(x, 1, 5, 'F'); } box(0, 4, 0, 12, 4, 0, 'L'); box(0, 4, 6, 12, 4, 6, 'L'); box(0, 5, 1, 12, 5, 5, 'P'); box(1, 4, 1, 3, 4, 1, 'P'); box(5, 4, 1, 7, 4, 1, 'P'); box(9, 4, 1, 11, 4, 1, 'P'); box(0, 6, 3, 12, 6, 3, 'L'); for (const x of [2, 6, 10]) set(x, 4, 3, 'i'); } },
  chale: { about: 'chalé de 9x7 para dar ou fazer de visita: cantos de tora, janelas, telhado de duas águas', legend: { C: 'cobblestone', O: 'oak_log', P: 'oak_planks', S: 'spruce_planks', L: 'spruce_slab', G: 'glass_pane', D: 'oak_door', i: 'torch' }, size: [11, 9, 9],
    draw: ({ set, box, ring }) => { box(1, 0, 1, 9, 0, 7, 'C'); ring(1, 1, 9, 7, 1, 3, 'P'); ring(1, 1, 9, 7, 1, 1, 'C'); box(2, 1, 2, 8, 3, 6, ' '); for (const [x, z] of [[1, 1], [9, 1], [1, 7], [9, 7]]) box(x, 1, z, x, 3, z, 'O'); for (const x of [3, 7]) { set(x, 2, 7, 'G'); set(x, 2, 1, 'G'); } set(1, 2, 4, 'G'); set(9, 2, 4, 'G'); set(5, 1, 7, 'D'); set(5, 2, 7, 'D'); for (let k = 0; k <= 4; k++) for (const z of [k, 8 - k]) box(0, 4 + k, z, 10, 4 + k, z, k === 4 ? 'L' : 'S'); for (let k = 1; k < 4; k++) for (const x of [1, 9]) box(x, 3 + k, k + 1, x, 3 + k, 7 - k, 'P'); for (let k = 1; k < 4; k++) box(2, 3 + k, k + 1, 8, 3 + k, 7 - k, ' '); set(3, 1, 2, 'i'); set(7, 1, 2, 'i'); } },
  estufa: { about: 'estufa de vidro com canteiros e água no meio; plante depois com plant', legend: { S: 'stone_bricks', O: 'oak_log', G: 'glass', D: 'oak_door', T: 'dirt', i: 'lantern' }, size: [9, 7, 6],
    draw: ({ set, box, ring }) => { box(0, 0, 0, 8, 0, 6, 'S'); box(1, 0, 1, 7, 0, 2, 'T'); box(1, 0, 4, 7, 0, 5, 'T'); ring(0, 0, 8, 6, 1, 3, 'G'); box(1, 1, 1, 7, 3, 5, ' '); for (const [x, z] of [[0, 0], [8, 0], [0, 6], [8, 6], [4, 0], [4, 6]]) box(x, 1, z, x, 3, z, 'O'); ring(0, 0, 8, 6, 4, 4, 'O'); box(1, 4, 1, 7, 4, 5, 'G'); set(0, 1, 3, 'D'); set(0, 2, 3, 'D'); set(4, 1, 3, 'i'); } },
  pier: { about: 'píer de madeira sobre a água, com estacas e lanternas; a ponta é larga para amarrar barco', legend: { P: 'spruce_planks', L: 'spruce_slab', O: 'spruce_log', F: 'spruce_fence', i: 'lantern' }, size: [7, 13, 5],
    draw: ({ set, box }) => { for (const z of [0, 4, 8, 12]) for (const x of [2, 4]) box(x, 0, z, x, 1, z, 'O'); for (const x of [0, 6]) box(x, 0, 12, x, 1, 12, 'O'); box(2, 2, 0, 4, 2, 9, 'P'); box(0, 2, 9, 6, 2, 12, 'P'); for (const z of [1, 5]) for (const x of [2, 4]) { set(x, 3, z, 'F'); set(x, 4, z, 'i'); } for (const x of [0, 6]) { set(x, 3, 12, 'F'); set(x, 4, 12, 'i'); set(x, 3, 9, 'F'); } } },
  portico: { about: 'pórtico de entrada para vila, jardim ou caminho, com lanternas penduradas', legend: { S: 'stone_bricks', Q: 'chiseled_stone_bricks', O: 'spruce_log', L: 'spruce_slab', P: 'spruce_planks', i: 'lantern' }, size: [9, 3, 7],
    draw: ({ set, box }) => { for (const x of [1, 7]) { box(x, 0, 0, x, 0, 2, 'S'); box(x, 1, 1, x, 1, 1, 'Q'); box(x, 2, 1, x, 4, 1, 'O'); } box(1, 5, 1, 7, 5, 1, 'P'); box(0, 5, 0, 8, 5, 0, 'L'); box(0, 5, 2, 8, 5, 2, 'L'); set(0, 5, 1, 'P'); set(8, 5, 1, 'P'); box(2, 6, 1, 6, 6, 1, 'L'); set(3, 4, 1, 'i'); set(5, 4, 1, 'i'); } },
  muro: { about: 'trecho de muro com passagem e duas torrinhas; repita o trecho reto dos lados para fechar uma área', legend: { S: 'stone_bricks', C: 'cobblestone', W: 'stone_brick_wall', K: 'stone_brick_slab', i: 'lantern' }, size: [15, 3, 7],
    draw: ({ set, box }) => { box(0, 0, 0, 14, 0, 2, 'C'); box(0, 1, 1, 14, 3, 1, 'S'); box(6, 1, 0, 8, 3, 2, ' '); for (const x of [4, 9]) { box(x, 1, 0, x + 1, 5, 2, 'S'); for (const z of [0, 2]) { set(x, 6, z, 'W'); set(x + 1, 6, z, 'W'); } } box(6, 4, 0, 8, 4, 2, 'S'); for (let x = 0; x < 15; x += 2) if (x < 4 || x > 10) set(x, 4, 1, 'W'); set(4, 6, 1, 'i'); set(10, 6, 1, 'i'); } },
  estatua: { about: 'estátua de robô de 11 de altura num pedestal; troque blocos e pose para virar qualquer personagem', legend: { S: 'stone_bricks', I: 'iron_block', G: 'gray_concrete', C: 'cyan_concrete', R: 'redstone_block', W: 'iron_bars' }, size: [7, 5, 13],
    draw: ({ set, box }) => { box(0, 0, 0, 6, 0, 4, 'S'); box(1, 1, 1, 5, 1, 3, 'S'); for (const x of [2, 4]) box(x, 2, 2, x, 4, 2, 'G'); box(2, 5, 1, 4, 7, 3, 'I'); set(3, 6, 3, 'R'); for (const x of [1, 5]) { box(x, 5, 2, x, 7, 2, 'G'); } set(3, 8, 2, 'G'); box(2, 9, 1, 4, 11, 3, 'I'); set(2, 10, 3, 'C'); set(4, 10, 3, 'C'); set(3, 12, 2, 'W'); } },
  armazem: { about: 'armazém de 9x7 com paredes de barril para guardar, porta larga e mezanino', legend: { S: 'stone_bricks', O: 'oak_log', P: 'oak_planks', B: 'barrel', L: 'oak_slab', H: 'ladder', G: 'glass_pane', i: 'lantern' }, size: [9, 7, 8],
    draw: ({ set, box, ring }) => { box(0, 0, 0, 8, 0, 6, 'S'); ring(0, 0, 8, 6, 1, 6, 'P'); box(1, 1, 1, 7, 6, 5, ' '); for (const [x, z] of [[0, 0], [8, 0], [0, 6], [8, 6], [2, 6], [6, 6]]) box(x, 1, z, x, 6, z, 'O'); box(3, 1, 6, 5, 3, 6, ' '); box(1, 1, 1, 7, 2, 1, 'B'); set(1, 1, 1, 'P'); box(1, 4, 1, 7, 4, 2, 'P'); for (let y = 1; y <= 4; y++) set(1, y, 2, 'H'); box(3, 5, 1, 6, 5, 1, 'B'); for (const x of [4]) set(x, 5, 6, 'G'); set(0, 3, 3, 'G'); set(8, 3, 3, 'G'); box(0, 7, 0, 8, 7, 6, 'L'); set(5, 1, 3, 'i'); } },
};
// Rooms that fit together: all 7x7, floor to ceiling 5, a way through in the middle of the south wall, and a mark where the others may open.
const ROOM = { S: 'stone_bricks', O: 'oak_log', P: 'oak_planks', G: 'glass_pane', i: 'lantern' };
const room = (fill, windows = 'nwe') => ({ set, box, ring }) => {
  box(0, 0, 0, 6, 0, 6, 'P'); ring(0, 0, 6, 6, 0, 0, 'S'); ring(0, 0, 6, 6, 1, 3, 'P'); box(1, 1, 1, 5, 3, 5, ' '); box(0, 4, 0, 6, 4, 6, 'P');
  for (const [x, z] of [[0, 0], [6, 0], [0, 6], [6, 6]]) box(x, 1, z, x, 4, z, 'O');
  for (const [side, x, z] of [['n', 3, 0], ['w', 0, 3], ['e', 6, 3]]) if (windows.includes(side)) set(x, 2, z, 'G');
  box(3, 1, 6, 3, 2, 6, ' ');
  fill({ set, box, ring });
};
const MODULE = 'cômodo modular 7x7: encoste outro dividindo a parede e abra 1x2 no meio dela';
Object.assign(MODELS, {
  quarto: { about: `quarto com tapete, estante e baú; a cama vai depois com home_bed. ${MODULE}`, legend: { ...ROOM, C: 'chest', B: 'bookshelf', T: 'red_carpet', F: 'flower_pot', K: 'spruce_slab' }, size: [7, 7, 5],
    draw: room(({ set, box }) => { box(2, 1, 2, 4, 1, 4, 'T'); box(1, 1, 1, 1, 2, 1, 'B'); set(5, 1, 1, 'C'); set(5, 1, 5, 'K'); set(1, 1, 5, 'K'); set(1, 2, 5, 'i'); set(5, 2, 5, 'F'); }) },
  cozinha: { about: `cozinha com fornalhas, defumador, bancada e mesa. ${MODULE}`, legend: { ...ROOM, F: 'furnace', M: 'smoker', B: 'barrel', K: 'smooth_stone', A: 'cauldron', E: 'oak_fence', T: 'oak_pressure_plate', W: 'crafting_table' }, size: [7, 7, 5],
    draw: room(({ set }) => { set(1, 1, 1, 'B'); set(2, 1, 1, 'F'); set(3, 1, 1, 'K'); set(4, 1, 1, 'M'); set(5, 1, 1, 'B'); set(5, 1, 2, 'A'); set(5, 1, 3, 'W'); set(1, 1, 2, 'K'); set(1, 1, 4, 'E'); set(1, 2, 4, 'T'); set(1, 2, 2, 'i'); set(5, 1, 5, 'K'); set(5, 2, 5, 'i'); }) },
  sala: { about: `sala de estar com lareira de pedra, estantes e tapete. ${MODULE}`, legend: { ...ROOM, R: 'bricks', N: 'netherrack', B: 'bookshelf', T: 'light_gray_carpet', J: 'jukebox', F: 'flower_pot', K: 'spruce_slab' }, size: [7, 7, 5],
    draw: room(({ set, box }) => { box(2, 1, 1, 4, 3, 1, 'R'); set(3, 1, 1, 'N'); set(3, 2, 1, ' '); box(1, 1, 1, 1, 2, 1, 'B'); box(5, 1, 1, 5, 2, 1, 'B'); box(2, 1, 3, 4, 1, 4, 'T'); box(1, 1, 3, 1, 1, 4, 'K'); box(5, 1, 3, 5, 1, 4, 'K'); set(5, 1, 5, 'J'); set(1, 1, 5, 'P'); set(1, 2, 5, 'i'); }, 'we') },
  encantamento: { about: `sala de encantamento nível 30: mesa no centro, 15 estantes em volta com 1 bloco livre, tudo liberado entre elas. ${MODULE}`, legend: { ...ROOM, B: 'bookshelf', E: 'enchanting_table', T: 'purple_carpet', L: 'sea_lantern' }, size: [7, 7, 5],
    draw: room(({ set, ring }) => { ring(1, 1, 5, 5, 1, 1, 'B'); set(3, 1, 5, ' '); set(3, 1, 3, 'E'); for (const [x, z] of [[1, 1], [5, 1], [1, 5], [5, 5]]) set(x, 2, z, 'i'); for (const [x, z] of [[0, 3], [6, 3], [3, 0]]) set(x, 4, z, 'L'); }) },
  oficina: { about: `oficina com bancadas, bigorna, rebolo e fornalhas de fundição. ${MODULE}`, legend: { ...ROOM, W: 'crafting_table', A: 'anvil', R: 'grindstone', X: 'stonecutter', M: 'smithing_table', F: 'furnace', B: 'blast_furnace', C: 'chest' }, size: [7, 7, 5],
    draw: room(({ set }) => { set(1, 1, 1, 'B'); set(2, 1, 1, 'F'); set(3, 1, 1, 'F'); set(5, 1, 1, 'C'); set(1, 1, 3, 'W'); set(1, 1, 4, 'M'); set(5, 1, 3, 'A'); set(5, 1, 4, 'X'); set(5, 1, 5, 'R'); set(1, 1, 5, 'P'); set(1, 2, 5, 'i'); }) },
  fornalhas: { about: `sala de fornalhas: alto-forno para minério, defumador para comida, duas fornalhas, bancada, baú e barris para carvão. Fica ótima no porão (floor 0). ${MODULE}`, legend: { ...ROOM, B: 'blast_furnace', M: 'smoker', F: 'furnace', A: 'barrel', W: 'crafting_table', C: 'chest', K: 'smooth_stone' }, size: [7, 7, 5],
    draw: room(({ set }) => { set(1, 1, 1, 'A'); set(2, 1, 1, 'F'); set(3, 1, 1, 'B'); set(4, 1, 1, 'F'); set(5, 1, 1, 'A'); set(1, 1, 3, 'M'); set(5, 1, 3, 'W'); set(1, 1, 4, 'A'); set(5, 1, 4, 'C'); for (const x of [1, 5]) { set(x, 1, 5, 'K'); set(x, 2, 5, 'i'); } }, '') },
  deposito: { about: `depósito com três paredes de barril em dois andares, um tipo de coisa em cada coluna. ${MODULE}`, legend: { ...ROOM, B: 'barrel', L: 'sea_lantern' }, size: [7, 7, 5],
    draw: room(({ set, box }) => { box(1, 1, 1, 5, 2, 1, 'B'); box(1, 1, 2, 1, 2, 4, 'B'); box(5, 1, 2, 5, 2, 4, 'B'); set(3, 4, 3, 'L'); set(1, 1, 5, 'P'); set(1, 2, 5, 'i'); }, '') },
  pocoes: { about: `sala de poções com suportes, caldeirões e fungo do Nether em canteiro. ${MODULE}`, legend: { ...ROOM, Q: 'brewing_stand', A: 'cauldron', B: 'barrel', N: 'soul_sand', K: 'smooth_stone', C: 'chest' }, size: [7, 7, 5],
    draw: room(({ set, box }) => { box(1, 1, 1, 5, 1, 1, 'K'); set(2, 2, 1, 'Q'); set(4, 2, 1, 'Q'); set(1, 1, 3, 'A'); set(5, 1, 3, 'A'); box(5, 0, 4, 5, 0, 5, 'N'); set(1, 1, 5, 'B'); set(1, 1, 4, 'C'); set(1, 2, 5, 'i'); }) },
  corredor: { about: 'corredor modular 5x7 para ligar cômodos ou casas: vão de 1x2 nas duas pontas, janelas dos lados', legend: { ...ROOM }, size: [5, 7, 5],
    draw: ({ set, box, ring }) => { box(0, 0, 0, 4, 0, 6, 'P'); ring(0, 0, 4, 6, 1, 3, 'P'); box(1, 1, 1, 3, 3, 5, ' '); box(0, 4, 0, 4, 4, 6, 'P'); for (const [x, z] of [[0, 0], [4, 0], [0, 6], [4, 6]]) box(x, 1, z, x, 4, z, 'O'); for (const z of [0, 6]) box(2, 1, z, 2, 2, z, ' '); for (const z of [2, 4]) { set(0, 2, z, 'G'); set(4, 2, z, 'G'); } set(1, 1, 3, 'i'); } },
  varanda: { about: 'varanda coberta 7x4 para pôr na frente de um cômodo ou da casa: o lado norte encosta na parede', legend: { P: 'oak_planks', O: 'oak_log', F: 'oak_fence', L: 'oak_slab', i: 'lantern', K: 'spruce_slab' }, size: [7, 4, 5],
    draw: ({ set, box }) => { box(0, 0, 0, 6, 0, 3, 'P'); for (const x of [0, 6]) box(x, 1, 3, x, 3, 3, 'O'); for (const x of [1, 2, 4, 5]) set(x, 1, 3, 'F'); for (const z of [1, 2]) { set(0, 1, z, 'F'); set(6, 1, z, 'F'); } box(0, 4, 0, 6, 4, 3, 'L'); set(1, 1, 1, 'K'); set(5, 1, 1, 'K'); set(1, 2, 3, 'i'); set(5, 2, 3, 'i'); } },
  estacao: { about: 'estação de trilho coberta: linha no meio, plataforma dos dois lados, bancos, baú de minecart; emende o rail nas duas pontas', legend: { S: 'stone_bricks', K: 'smooth_stone', O: 'spruce_log', P: 'spruce_planks', L: 'spruce_slab', G: 'gravel', R: 'rail', B: 'barrel', i: 'lantern' }, size: [15, 9, 8],
    draw: ({ set, box }) => { box(0, 0, 0, 14, 0, 8, 'S'); box(0, 0, 4, 14, 0, 4, 'G'); box(0, 1, 0, 14, 1, 2, 'K'); box(0, 1, 6, 14, 1, 8, 'K'); box(0, 1, 3, 14, 1, 3, ' '); box(0, 1, 5, 14, 1, 5, ' '); box(0, 1, 4, 14, 1, 4, 'R'); for (const x of [1, 7, 13]) for (const z of [1, 7]) box(x, 2, z, x, 5, z, 'O'); box(0, 6, 0, 14, 6, 8, 'P'); box(0, 7, 2, 14, 7, 6, 'L'); for (const x of [3, 4, 10, 11]) { set(x, 2, 0, 'L'); set(x, 2, 8, 'L'); } set(6, 2, 0, 'B'); set(8, 2, 0, 'B'); for (const x of [2, 12]) for (const z of [1, 7]) set(x, 2, z, 'i'); } },
  feira: { about: 'barraca de feira com balcão, barris e toldo listrado; faça três lado a lado para um mercado', legend: { P: 'oak_planks', F: 'oak_fence', B: 'barrel', R: 'red_wool', W: 'white_wool', i: 'lantern', K: 'spruce_slab' }, size: [5, 4, 5],
    draw: ({ set, box }) => { box(0, 0, 0, 4, 0, 3, 'P'); for (const x of [0, 4]) for (const z of [0, 3]) box(x, 1, z, x, 3, z, 'F'); box(1, 1, 3, 3, 1, 3, 'B'); set(1, 1, 0, 'B'); set(3, 1, 0, 'B'); set(2, 1, 0, 'K'); set(1, 2, 0, 'i'); for (let x = 0; x < 5; x++) box(x, 4, 0, x, 4, 3, x % 2 ? 'W' : 'R'); } },
  portal_enfeite: { about: 'moldura para um portal do Nether já aceso: escadaria, colunas e lanternas em volta de um vão livre de 4x1x5', legend: { B: 'polished_blackstone_bricks', K: 'polished_blackstone_brick_slab', C: 'chiseled_polished_blackstone', N: 'netherrack', G: 'gold_block', i: 'soul_lantern' }, size: [10, 5, 8],
    draw: ({ set, box }) => { for (const x of [0, 9]) { box(x, 0, 1, x, 0, 3, 'B'); box(x, 1, 2, x, 5, 2, 'B'); set(x, 6, 2, 'G'); set(x, 7, 2, 'i'); } for (const x of [1, 8]) { box(x, 0, 1, x, 0, 3, 'B'); box(x, 1, 2, x, 3, 2, 'C'); set(x, 4, 2, 'K'); } box(2, 0, 0, 7, 0, 1, 'B'); box(2, 0, 3, 7, 0, 4, 'B'); for (const x of [0, 9]) { set(x, 0, 0, 'N'); set(x, 0, 4, 'N'); } } },
});
function showModel(kind) {
  const k = plain(String(kind || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ /g, '_'));
  const m = Object.hasOwn(MODELS, k) && MODELS[k];
  if (!m) return { models: Object.fromEntries(Object.entries(MODELS).map(([n, v]) => [n, `${v.about} (${v.size[0]}x${v.size[1]}, ${v.size[2]} de altura)`])), note: 'peça models com o nome do mais parecido com a obra e use a planta como base: proporção, base de pedra, cantos, telhado e luz' };
  const layers = sketch(...m.size, m.draw);
  const need = {};
  for (const c of layers.flat().join('')) if (m.legend[c]) need[m.legend[c]] = (need[m.legend[c]] || 0) + 1;
  for (const n of Object.keys(need)) if (/_door$/.test(n)) need[n] /= 2;
  return { model: k, about: m.about, layers, legend: Object.entries(m.legend).filter(([, b]) => need[b]).map(([letter, block]) => ({ letter, block })), materials: need, note: 'é uma base, não uma cópia: ajuste tamanho, madeira, pedra e detalhes ao pedido e ao que você tem, e então mande a sua planta em build_plan' };
}

// ---- remodelling: the 7x7 rooms of the models put in her house, inside a storey it has or as a new room against a wall ----
const ROOMS = ['quarto', 'cozinha', 'sala', 'encantamento', 'oficina', 'fornalhas', 'deposito', 'pocoes'];
const SPREADS = /_carpet$|_slab$|^(barrel|smooth_stone|cobblestone|bookshelf|bricks|netherrack)$/;  // what fills the wider room; the rest stays one of each
const KEEPS = /chest$|^barrel$|furnace$|^smoker$|_bed$|^brewing_stand$/;  // never broken with something inside
const CHEAPER = { stone_bricks: ['cobblestone'], smooth_stone: ['cobblestone'], glass_pane: ['glass', '_planks'], lantern: ['torch'], bricks: ['cobblestone'], sea_lantern: ['glowstone', '_planks'], soul_sand: ['dirt'] };
const roomsOf = (h) => (mine.rooms || []).filter((r) => r.house === key(h.door));
const spotOf = (r, a, y, k) => new Vec3(r.x + r.d[1] * -a + r.d[0] * k, r.y + y, r.z + r.d[0] * a + r.d[1] * k);  // a: along the wall, k: away from it
const openings = () => (mine.rooms || []).filter((r) => r.side && r.open).flatMap((r) => [1, 2].map((y) => spotOf(r, 0, y, 0)));
function annexBox(r) {
  const [p, q] = [spotOf(r, -3, 0, 1), spotOf(r, 3, 0, 6)];
  return { x1: Math.min(p.x, q.x), x2: Math.max(p.x, q.x), z1: Math.min(p.z, q.z), z2: Math.max(p.z, q.z), y1: r.y, y2: r.y + 4 };
}
const annexes = () => (mine.rooms || []).filter((r) => r.side || r.box).map((r) => r.box || annexBox(r));  // the cellar is one of them, under the house
const inAnnex = (p, m = 0) => plain(bot.game.dimension) === 'overworld' && annexes().some((b) => p.x >= b.x1 - m && p.x <= b.x2 + m && p.z >= b.z1 - m && p.z <= b.z2 + m && p.y >= b.y1 - 2 && p.y <= b.y2 + 3);

// What holds a room up where the ground falls away: a stone footing all around over a small gap, columns down to the ground over a deep one.
const DEEPEST = 20;
function gapUnder(x, y, z) {
  let n = 0;
  while (n <= DEEPEST && !solid(bot.blockAt(new Vec3(x, y - 1 - n, z)))) n++;
  return n;
}
function legsFor(r) {
  const feet = [];
  for (let k = 1; k <= 6; k++) for (let a = -3; a <= 3; a++) if (k === 6 || Math.abs(a) === 3) { const p = spotOf(r, a, 0, k); feet.push({ a, k, p, n: gapUnder(p.x, p.y, p.z) }); }
  if (Math.max(...feet.map((q) => q.n)) > DEEPEST) throw new Error(`o chão desse lado fica a mais de ${DEEPEST} blocos: escolha outro`);
  return feet.flatMap(({ a, k, p, n }) => {
    const post = (k === 6 && (Math.abs(a) === 3 || !a)) || (Math.abs(a) === 3 && k === 3);
    if (!n || (n > 2 && !post)) return [];
    return Array.from({ length: n }, (_, i) => [p.x, p.y - 1 - i, p.z, n > 2 ? r.of.O : r.of.S]);
  });
}
// A free build with nothing under it: its lowest corners, when none of the lowest blocks but a few touch the ground.
function overAir(all) {
  const y = Math.min(...all.filter((k) => k.want).map((k) => k.p.y));
  const low = all.filter((k) => k.want && k.p.y === y);
  const up = low.filter((k) => gapUnder(k.p.x, y, k.p.z) > 0);
  if (up.length < low.length * 0.5) return null;
  const [xs, zs] = [low.map((k) => k.p.x), low.map((k) => k.p.z)];
  return [[Math.min(...xs), Math.min(...zs)], [Math.max(...xs), Math.min(...zs)], [Math.min(...xs), Math.max(...zs)], [Math.max(...xs), Math.max(...zs)]]
    .map(([x, z]) => ({ x, z, from: y - 1, blocks: gapUnder(x, y, z) })).filter((c) => c.blocks);
}

// What each letter is made of here: the wood of the house, and the plainer stone or light when the better one is not at hand.
function materials(kind, h) {
  const m = MODELS[kind];
  const layers = sketch(...m.size, m.draw);
  const have = (n) => count(n) + inChests(n, 64);
  const wood = /_planks$/.test(h.wallOf) ? h.wallOf.replace('_planks', '') : 'oak';
  const all = [...new Set([...bot.inventory.items().map((i) => i.name), ...myChests(64).flatMap((c) => Object.keys(c.known?.items || {}))])];
  const out = {};
  for (const [c, name] of Object.entries(m.legend)) {
    const n = layers.flat().join('').split(c).length - 1;
    let to = name.replace(/^oak_/, `${wood}_`);
    if (!bot.registry.blocksByName[to]) to = name;
    const less = (CHEAPER[to] || []).map((k) => (k === '_planks' ? `${wood}_planks` : k));
    if (have(to) < n) to = less.find((k) => have(k) >= n) || (/_(carpet|slab)$/.test(to) && all.find((k) => k.endsWith(to.match(/_(carpet|slab)$/)[0]) && have(k) >= Math.min(n, 4))) || less[less.length - 1] || to;
    out[c] = to;
  }
  return { layers, of: out };
}

// The pieces of a room, in the world: `shell` is floor, walls and roof (only of a new one), `inside` what stands in it.
function drawRoom(r, h) {
  const { layers } = materials(r.kind, h);
  const at = (y, z, x) => { const c = layers[y]?.[z]?.[x]; return !c || c === '.' ? undefined : c === ' ' ? null : r.of[c]; };
  const shell = [];
  const inside = [];
  if (r.side) {
    for (const [x, y, z, want] of r.legs || []) shell.push({ p: new Vec3(x, y, z), want });
    for (let y = 0; y < 5; y++) for (let k = 1; k <= 6; k++) for (let a = -3; a <= 3; a++) {
      const want = at(y, 6 - k, a + 3);
      if (want === undefined) continue;
      const wall = y === 0 || y === 4 || k === 6 || Math.abs(a) === 3;
      const p = spotOf(r, a, y, k);
      if (wall && extraDoor(p)) continue;
      const through = k >= 4 && !a && (y === 1 || y === 2) && (mine.rooms || []).some((q) => q !== r && q.open && q.house === r.house && q.side === r.side && q.step === r.step + 1);
      if (wall) shell.push({ p, want: through ? null : want }); else { if (want && !through) inside.push({ p, want }); shell.push({ p, want: null }); }
    }
    return { shell, inside };
  }
  // Seen from the way in, stretched to the storey: the corners and walls stay at the walls. The enchanting table needs its shelves two blocks off, so that one is not.
  const y0 = storeyOf(r, h);
  const [cx, cz] = [(h.x1 + h.x2) >> 1, (h.z1 + h.z2) >> 1];
  const [ax, az] = [(h.x2 - h.x1 - 2) >> 1, (h.z2 - h.z1 - 2) >> 1];
  const [wide, deep] = h.out[0] ? [az, ax] : [ax, az];
  const back = (o, half) => (r.kind === 'encantamento' ? (Math.abs(o) <= 2 ? [o, true] : null) : Math.abs(o) === half ? [2 * Math.sign(o), true] : Math.abs(o) === half - 1 && half > 1 ? [Math.sign(o), true] : [0, !o]);
  const ladders = [...h.inner].map(([x, z]) => new Vec3(x, 0, z)).filter((p) => [1, 0, -1].some((k) => bot.blockAt(new Vec3(p.x, y0 + 1 + k, p.z))?.name === 'ladder'));
  const free = [...(r.floor === 1 ? [...doorway(h.door, h.out, 3), ...roomsOf(h).filter((q) => q.side && q.step === 1).flatMap((q) => [1, 2].map((k) => spotOf(q, 0, 1, -k)))] : []), ...ladders, ...ladders.flatMap((p) => SIDEWAYS.map((f) => p.plus(f)))];
  for (let a = -wide; a <= wide; a++) for (let k = -deep; k <= deep; k++) {
    const [s, t] = [back(a, wide), back(k, deep)];
    if (!s || !t) continue;
    const p = new Vec3(cx - h.out[1] * -a + h.out[0] * k, y0, cz + h.out[0] * a + h.out[1] * k);
    if (free.some((q) => q.x === p.x && q.z === p.z)) continue;
    for (let y = 1; y <= 3; y++) {
      const want = at(y, t[0] + 3, s[0] + 3);
      if (!want) break;  // nothing hangs in the air
      if (!(s[1] && t[1]) && !SPREADS.test(want)) break;
      inside.push({ p: p.offset(0, y, 0), want });
    }
  }
  return { shell, inside };
}

const needOf = (list) => list.filter((k) => k.want && !fits(k)).reduce((o, k) => ({ ...o, [k.want]: (o[k.want] || 0) + 1 }), {});
// From her chests, and what can be made of what she has. What is still missing, by name.
async function gatherFor(need, me) {
  if (bot.game.gameMode === 'creative') return {};
  const left = await stock(need, me);
  if (left.blast_furnace) { await bring({ smooth_stone: 3 }, me); await smoothStone(3, me).catch(() => check(me)); }
  // The small wood these take, made first: recipes are not worked out by themselves two steps down.
  const wood = (bot.inventory.items().find((i) => /_(log|planks)$/.test(i.name))?.name || myChests(64).flatMap((c) => Object.keys(c.known?.items || {})).find((n) => /_(log|planks)$/.test(n)) || 'oak_log').replace(/_(log|planks)$/, '');
  const sticks = left.ladder ? Math.ceil(left.ladder / 3) * 7 : 0;
  const slabs = (left.barrel || 0) * 2;
  const boards = (left.barrel || 0) * 6 + (left.chest || 0) * 8 + (left.crafting_table || 0) * 4 + Math.ceil(sticks / 4) * 2 + Math.ceil(slabs / 6) * 3;
  if (boards) {
    await stock({ [`${wood}_planks`]: boards + (need[`${wood}_planks`] || 0) }, me);
    if (count('stick') < sticks) await ops.craft({ item: 'stick', count: sticks - count('stick') }, me).catch(() => check(me));
    if (count(`${wood}_slab`) < slabs) await ops.craft({ item: `${wood}_slab`, count: slabs - count(`${wood}_slab`) }, me).catch(() => check(me));
  }
  for (const n of ['blast_furnace', 'smoker']) if (left[n]) await ops.craft({ item: 'furnace', count: left[n] }, me).catch(() => check(me));
  for (const [n, k] of Object.entries(left)) {
    if (/_(planks|log)$|cobblestone/.test(n)) continue;
    for (let i = 0; i < 2 && count(n) < need[n]; i++) {
      if (i) await ops.craft({ item: 'stick', count: 4 }, me).catch(() => check(me));  // fences, ladders and torches fail for the lack of them
      await ops.craft({ item: n, count: need[n] - count(n) }, me).catch(() => check(me));
    }
  }
  return Object.fromEntries(Object.entries(need).filter(([n, k]) => count(n) < k).map(([n, k]) => [n, k - count(n)]));
}
async function emptied(p, me) {  // true when nothing of hers is in it
  const r = await ops.chest({ ...short(p) }, me).catch(() => { check(me); return null; });
  return !!r && !Object.keys(r.contents || {}).length;
}
const asLeft = (k) => fits(k) || (!k.want && bot.blockAt(k.p)?.boundingBox === 'empty') || (!k.want && FURNITURE.test(bot.blockAt(k.p)?.name || ''));

// ---- the cellar: a storey under the house, as wide as it, down a ladder from the inside. The holes left around it are filled with dirt. ----
const CELLAR = 4;  // from the floor of the house to that of the cellar
const storeyOf = (r, h) => (r.floor === 0 ? h.floor - CELLAR : r.floor === 1 ? h.floor : h.slabs[r.floor - 2]);
function hatchOf(h) {
  const at = (x, z, k = 1) => bot.blockAt(new Vec3(x, h.floor + k, z));
  const corners = [h.x1 + 1, h.x2 - 1].flatMap((x) => [h.z1 + 1, h.z2 - 1].map((z) => ({ x, z })));
  const way = doorway(h.door, h.out, 3);
  return corners.find((c) => at(c.x, c.z)?.name === 'ladder')
    || corners.filter((c) => [1, 2].every((k) => at(c.x, c.z, k)?.boundingBox === 'empty') && !way.some((w) => w.x === c.x && w.z === c.z)).sort((a, b) => Math.hypot(b.x - h.door.x, b.z - h.door.z) - Math.hypot(a.x - h.door.x, a.z - h.door.z))[0];
}
// What is hollow right around it, under the level of the house, and the trench along its walls.
function hollows(h) {
  const list = [];
  for (let x = h.x1 - 3; x <= h.x2 + 3; x++) for (let z = h.z1 - 3; z <= h.z2 + 3; z++) {
    const [dx, dz] = [Math.max(h.x1 - x, 0, x - h.x2), Math.max(h.z1 - z, 0, z - h.z2)];
    const off = Math.max(dx, dz);
    if (!off) continue;
    const top = solid(bot.blockAt(new Vec3(x, h.floor, z)));
    const beyond = [[x + Math.sign(x < h.x1 ? -dx : dx), z], [x, z + Math.sign(z < h.z1 ? -dz : dz)]].filter(([a, b]) => a !== x || b !== z).some(([a, b]) => solid(bot.blockAt(new Vec3(a, h.floor, b))));
    for (let y = h.floor - CELLAR + 1; y <= h.floor; y++) {
      const p = new Vec3(x, y, z);
      if (!/^(air|cave_air|void_air|short_grass|tall_grass|fern)$/.test(bot.blockAt(p)?.name || '')) continue;
      if (off > 1 ? y === h.floor || !top : !top && !beyond) continue;
      if (nextDoor(p) || farmsHere().some((f) => inFarm(p, f, 1)) || (mine.rooms || []).some((q) => { if (!q.side) return false; const b = annexBox(q); return x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2; })) continue;
      list.push({ p, off });
    }
  }
  // A pocket the earth already closes off, a step or two away, is nobody's hole.
  const by = new Map(list.map((k) => [key(k.p), k]));
  const open = new Set(list.filter((k) => k.off === 1 && (k.p.y === h.floor || SIDEWAYS.some((f) => { const q = k.p.plus(f); return q.x >= h.x1 && q.x <= h.x2 && q.z >= h.z1 && q.z <= h.z2 && !solid(bot.blockAt(q)); }))).map((k) => key(k.p)));
  for (const id of open) for (const f of FACES) { const q = key(by.get(id).p.plus(f)); if (by.has(q)) open.add(q); }
  return list.filter((k) => open.has(key(k.p))).sort((a, b) => b.off - a.off || a.p.y - b.p.y);
}
// Dirt from slopes out of the village: none is taken near the houses.
async function dirtFor(n, h, me, far = 0) {  // far: none of it from around the houses, only from that many blocks away
  if (count('dirt') >= n || bot.game.gameMode === 'creative') return;
  const [cx, cz] = [(h.x1 + h.x2) >> 1, (h.z1 + h.z2) >> 1];
  const [nx, nz] = NEIGHBOR[0] ? [(NEIGHBOR[0][0] + NEIGHBOR[0][2]) / 2 - cx, (NEIGHBOR[0][1] + NEIGHBOR[0][3]) / 2 - cz] : [0, 0];
  const ways = [null, [1, 0], [-1, 0], [0, 1], [0, -1]].sort((a, b) => (a ? a[0] * nx + a[1] * nz : -Infinity) - (b ? b[0] * nx + b[1] * nz : -Infinity));  // here first, then away from the neighbour
  for (const w of far ? ways.filter(Boolean) : ways) {
    if (night()) return;
    if (w) { me.progress = `${far ? 'chão' : 'porão'}: indo buscar terra longe das casas, ${count('dirt')}/${n}`; await travel(cx + w[0] * (far || 70), null, cz + w[1] * (far || 70), me).catch(() => check(me)); }
    for (let was = -1; count('dirt') < n && count('dirt') > was;) {
      was = count('dirt');
      me.progress = `${far ? 'chão' : 'porão'}: juntando terra, ${was}/${n}`;
      await ops.collect({ block: 'dirt', count: Math.min(64, n - was) }, me).catch(() => check(me));
    }
    if (count('dirt') >= n) return;
  }
}
// The walls of a cellar are her own drawing: each one whole, or parted in sectors, every sector one unbroken shape of one block.
const RING = ['norte', 'leste', 'sul', 'oeste'];  // from the inside, turning right: the end of one is the start of the next
function wallCells(h) {
  const row = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);
  return { norte: row(h.x1 + 1, h.x2 - 1).map((x) => [x, h.z1]), leste: row(h.z1 + 1, h.z2 - 1).map((z) => [h.x2, z]), sul: row(h.x2 - 1, h.x1 + 1).map((x) => [x, h.z2]), oeste: row(h.z2 - 1, h.z1 + 1).map((z) => [h.x1, z]) };
}
function readWalls(walls, legend, h) {
  const along = wallCells(h);
  const names = {};
  for (const { letter, block } of Array.isArray(legend) ? legend : []) {
    const b = bot.registry.blocksByName[plain(block)];
    if (!b || b.boundingBox !== 'block' || FURNITURE.test(b.name) || /^(sand|red_sand|gravel)$|_powder$|_(slab|stairs|wall|door|trapdoor|pane|leaves)$/.test(b.name)) throw new Error(`legend: ${plain(block)} não serve de parede, use um bloco inteiro`);
    names[String(letter)] = b.name;
  }
  const grid = [[], [], []];  // top to bottom, all four walls in a row
  for (const side of RING) {
    const w = along[side].length;
    let rows = (Array.isArray(walls) ? walls : []).find((k) => plainly(k?.side) === side)?.rows;
    if (typeof rows === 'string') rows = [rows];
    if (!Array.isArray(rows)) throw new Error(`falta a parede ${side}`);
    if (rows.length === 1 && [...rows[0]].length === 1) rows = [0, 1, 2].map(() => rows[0].repeat(w));
    if (rows.length !== 3 || rows.some((q) => [...q].length !== w)) throw new Error(`a parede ${side} tem 3 linhas (de cima para baixo) de ${w} letras, ou uma letra só para ela inteira`);
    rows.forEach((q, i) => { for (const c of q) { if (!names[c]) throw new Error(`a letra ${c} não está na legend`); grid[i].push(names[c]); } });
  }
  const long = grid[0].length;
  const seen = new Set();
  for (let i = 0; i < 3; i++) for (let k = 0; k < long; k++) {
    if (seen.has(`${i},${k}`)) continue;
    const next = [[i, k]];
    seen.add(`${i},${k}`);
    let n = 0;
    while (next.length) {
      const [a, b] = next.pop();
      n++;
      for (const [c, d] of [[a - 1, b], [a + 1, b], [a, (b + 1) % long], [a, (b + long - 1) % long]]) if (grid[c]?.[d] === grid[i][k] && !seen.has(`${c},${d}`)) { seen.add(`${c},${d}`); next.push([c, d]); }
    }
    if (n < 2) throw new Error(`${grid[i][k]} solto na parede ${RING.find((s, j) => k < RING.slice(0, j + 1).reduce((m, q) => m + along[q].length, 0))}: cada setor é uma forma contínua, de blocos encostados pelos lados, não blocos espalhados`);
  }
  const out = {};
  RING.flatMap((s) => along[s]).forEach(([x, z], k) => { for (let i = 0; i < 3; i++) out[`${x},${h.floor - 1 - i},${z}`] = grid[i][k]; });
  return out;
}
function askWalls(h) {
  const along = wallCells(h);
  const have = {};
  for (const [n, k] of [...bot.inventory.items().map((i) => [i.name, i.count]), ...myChests(64).flatMap((c) => Object.entries(c.known?.items || {}))]) if (/stone|andesite|diorite|granite|tuff|deepslate|brick|_planks$|_log$|calcite|basalt|quartz_block|terracotta|concrete$/.test(n) && !/_(slab|stairs|wall|pickaxe|axe|sword|shovel|hoe)$|redstone|ore$/.test(n)) have[n] = (have[n] || 0) + k;
  throw new Error(`o desenho das paredes do porão é seu: chame de novo com walls (norte, leste, sul e oeste, vistas de dentro, da esquerda para a direita: 3 linhas de cima para baixo, com ${along.norte.length} letras no norte e no sul e ${along.leste.length} no leste e no oeste; uma letra só = parede inteira) e legend. Parede é inteira ou dividida em setores, cada setor uma forma contínua de um bloco só. Pedras diferentes combinam, cruas ou polidas (4 fazem 4). Você tem: ${Object.entries(have).map(([n, k]) => `${k} ${n}`).join(', ')}`);
}
async function digCellar(r, h, me) {
  const y0 = storeyOf(r, h);
  const cells_ = (list, from, to) => list.flatMap(([x, z]) => Array.from({ length: to - from + 1 }, (_, i) => new Vec3(x, from + i, z)));
  const inner = cells_(h.inner, y0 + 1, y0 + 3);
  const walls = cells_(h.edge, y0 + 1, y0 + 3);
  const base = cells_(h.inner, y0, y0);
  const name = (p) => bot.blockAt(p)?.name || '';
  const wanted = (p) => r.walls[key(p)];
  if (!r.hatch) {
    for (const p of [...inner, ...walls, ...base]) {
      const b = bot.blockAt(p);
      if (/^(water|lava)$/.test(b?.name || '')) throw new Error(`tem ${b.name} embaixo da casa, em ${key(p)}: aí não dá porão`);
      if (b && b.boundingBox !== 'empty' && !NATURAL.has(b.name) && !/_ore$/.test(b.name) && !owns(b)) throw new Error(`tem ${b.name} embaixo da casa, em ${key(p)}: tire antes`);
    }
    const ring = cells_([...h.edge.map(([x, z]) => [x + (x === h.x1 ? -1 : x === h.x2 ? 1 : 0), z + (z === h.z1 ? -1 : z === h.z2 ? 1 : 0)])], h.floor - 1, h.floor - 1);
    if (ring.filter((p) => !solid(bot.blockAt(p)) && !solid(bot.blockAt(p.offset(0, 1, 0)))).length > ring.length * 0.4) throw new Error('o terreno cai demais em volta da casa: o porão ficaria de fora. Use side');
    const hatch = hatchOf(h);
    if (!hatch) throw new Error('os quatro cantos do térreo estão ocupados: libere um para a escada do porão');
    const have = (n) => count(n) + inChests(n, 64);
    r.stone = ['stone_bricks', 'cobblestone', 'cobbled_deepslate'].find((n) => have(n) >= base.length) || 'cobblestone';
    r.box = { x1: h.x1, x2: h.x2, z1: h.z1, z2: h.z2, y1: y0, y2: h.floor };
    r.hatch = hatch;
    save();
  }
  const col = (y) => new Vec3(r.hatch.x, y, r.hatch.z);
  const against = r.hatch.x === h.x1 + 1 ? 'west' : 'east';
  const back = (y) => col(y).plus(SIDES[against]);
  const steps = [h.floor, y0 + 3, y0 + 2, y0 + 1];
  const unseen = (p) => ((p.x === h.x1 || p.x === h.x2) && (p.z === h.z1 || p.z === h.z2)) || p.equals(back(p.y));  // the corners, and what is behind the ladder
  const undone = () => ({ inner: inner.filter((p) => solid(bot.blockAt(p)) && !FURNITURE.test(name(p)) && !(owns(bot.blockAt(p)) && !NATURAL.has(name(p)))), walls: walls.filter((p) => name(p) !== wanted(p) && !(unseen(p) && (solid(bot.blockAt(p)) || SIDEWAYS.map((f) => p.plus(f)).filter((q) => walls.some((k) => k.equals(q))).every((q) => solid(bot.blockAt(q)))))), base: base.filter((p) => !(solid(bot.blockAt(p)) && /stone|slate|andesite|diorite|granite|tuff/.test(name(p)))), ladder: steps.filter((y) => name(col(y)) !== 'ladder') });
  let left = undone();
  let around = hollows(h);
  if (![left.inner, left.walls, left.base, left.ladder, around].some((l) => l.length)) return null;
  me.limit += 25 * 60000;
  me.progress = 'porão: juntando material';
  if (!bestOf('pickaxe') || lasts(bestOf('pickaxe')) < 60) await ops.gear({ tools: ['pickaxe'] }, me).catch(() => check(me));
  if (bot.inventory.emptySlotCount() < 8) await ops.store({}, me).catch(() => check(me));
  const need = left.ladder.length ? { ladder: left.ladder.length } : {};
  for (const n of [...left.walls.map((p) => wanted(p) || r.stone), ...left.base.map(() => r.stone)]) need[n] = (need[n] || 0) + 1;
  const lack = await gatherFor(need, me);
  if (Object.keys(lack).length) return { still_need: lack };
  await bring({ dirt: around.length }, me);
  await dirtFor(around.length, h, me);
  const inside = new Vec3((h.x1 + h.x2) >> 1, h.floor + 1, (h.z1 + h.z2) >> 1);
  if (inside.distanceTo(bot.entity.position) > 24) await travel(inside.x, inside.y, inside.z, me);
  let why = '';
  const each = async (what, list, act) => {
    for (let pass = 0; pass < 3; pass++) {
      const todo = list();
      if (!todo.length) return;
      for (const [i, p] of todo.entries()) {
        check(me);
        me.progress = `porão: ${what} ${i}/${todo.length}`;
        try { await act(p); } catch (e) { check(me); why = `${what}: ${e.message}`; }
        if (i % 20 === 19) await pickUp(6, me).catch(() => check(me));
      }
    }
  };
  const put = async (p, want) => {
    const b = bot.blockAt(p);
    if (b && b.name === want) return;
    if (solid(b)) await dig(b);
    if (!count(want)) throw new Error(`acabou ${want}`);
    await place(want, p);
  };
  const rung = async (y) => {
    if (name(col(y)) === 'ladder') return;
    if (y < h.floor && !solid(bot.blockAt(back(y)))) await put(back(y), r.stone);
    if (solid(bot.blockAt(col(y)))) await dig(bot.blockAt(col(y)));
    await place('ladder', col(y), against);
  };
  // The way down first. Over solid ground the ladder goes in from above; over a hollow she drops in and puts it up from there.
  if (left.ladder.length) {
    me.progress = 'porão: abrindo a descida';
    if (bot.entity.position.y > h.floor + 0.5) await walk(new goals.GoalNear(r.hatch.x, h.floor + 1, r.hatch.z, 2), 30000).catch(() => check(me));
    for (const y of steps.slice(0, 3)) if (solid(bot.blockAt(col(y)))) await dig(bot.blockAt(col(y)));
    if (steps.slice(1, 3).every((y) => solid(bot.blockAt(back(y))))) for (const y of steps.slice(0, 3)) await rung(y);
    else {
      await walk(new goals.GoalNear(r.hatch.x, y0 + 2, r.hatch.z, 1), 30000);
      for (const y of [y0 + 2, y0 + 3, h.floor]) await rung(y);
    }
  }
  const away = (p) => Math.hypot(p.x - r.hatch.x, p.z - r.hatch.z);
  const fill = () => each('terra em volta', () => (count('dirt') ? hollows(h).map((k) => k.p) : []), async (p) => { await put(p, 'dirt'); disown(p); });
  await fill();
  await each('cavando', () => undone().inner.sort((a, b) => (a.y === y0 + 1) - (b.y === y0 + 1) || away(a) - away(b) || b.y - a.y), (p) => dig(bot.blockAt(p)));
  await pickUp(8, me).catch(() => check(me));
  await fill();  // with the dirt that came out
  around = hollows(h).filter((k) => k.p.y < h.floor);  // the trench on top can be closed from the outside, at any time
  // A few out of her reach, with the dirt in hand, do not stop the work: the wall closes them in.
  if (around.length && undone().walls.length && !(around.length <= 6 && count('dirt') >= around.length)) return { problem: `falta fechar o oco em volta com terra, e isso vem antes das paredes${why ? ` (${why})` : ''}`, still_need: { dirt: Math.max(0, around.length - count('dirt')) }, ...(night() ? { when: 'terra só tem longe das casas, e de noite o corpo não sai: de manhã ele busca e continua o porão sozinho. Até lá faça outra coisa, e não tire terra daqui' } : {}) };
  await each('paredes', () => undone().walls.sort((a, b) => unseen(b) - unseen(a) || a.y - b.y || away(a) - away(b)), (p) => put(p, wanted(p) || r.stone));
  await each('piso', () => undone().base.sort((a, b) => away(b) - away(a)), (p) => put(p, r.stone));
  await each('limpando', () => undone().inner, (p) => dig(bot.blockAt(p)));  // steps of hers left there
  for (const y of [y0 + 1, y0 + 2, y0 + 3, h.floor]) await rung(y).catch((e) => { check(me); why = `escada: ${e.message}`; });
  const midZ = (h.z1 + h.z2) >> 1;
  for (const [x, side] of [[h.x1 + 1, 'west'], [h.x2 - 1, 'east']]) if (count('torch') && name(new Vec3(x, y0 + 3, midZ)).endsWith('air')) await place('torch', new Vec3(x, y0 + 3, midZ), side).catch(() => check(me));
  await pickUp(8, me).catch(() => check(me));
  why = '';
  if (hollows(h).length) await fill();
  left = undone();
  around = hollows(h);
  const n = left.inner.length + left.walls.length + left.base.length + left.ladder.length;
  if (!n) return null;  // what is left of the trench outside does not keep the furniture waiting
  return { cellar: { dig: left.inner.length, walls: left.walls.length, floor: left.base.length, ladder: left.ladder.length, dirt_around: around.length }, ...(around.length > count('dirt') ? { still_need: { dirt: around.length - count('dirt') } } : {}), ...(why ? { problem: why } : {}) };
}
// A blast furnace takes smooth stone, which is stone burnt twice.
async function smoothStone(n, me) {
  const fire = bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 32 });
  if (!fire) return;
  for (const [item, made] of [['cobblestone', 'stone'], ['stone', 'smooth_stone']]) {
    const k = Math.min(3, n - count('smooth_stone') - (made === 'stone' ? count('stone') : 0));
    if (k <= 0) continue;
    await bring({ [item]: k, coal: 1 }, me);
    const fuel = ['coal', 'charcoal'].find((f) => count(f)) || planks();
    if (count(item) && fuel) { me.progress = `assando ${item} para o alto-forno`; await ops.smelt({ ...short(fire.position), item, fuel, count: k }, me); }
  }
}

async function workRoom(r, h, me) {
  r.at = Date.now();
  if (r.floor === 0) { const w = await digCellar(r, h, me); if (w) return { finished: false, ...w, note: 'chame remodel sem nada: continua daqui' }; }
  const plan = drawRoom(r, h);
  const inner = new Set(plan.inside.map((k) => key(k.p)));
  const good = (k) => asLeft(k) || (!!k.want && !openFaces(k.p).length) || (!k.want && inner.has(key(k.p)) && !NATURAL.has(bot.blockAt(k.p)?.name));
  const shut = (k) => {  // steps of hers closed in there: taken out once the way in is open
    const [x, z] = [k.p.x - r.x, k.p.z - r.z];
    return !k.want && Math.abs(z * r.d[0] - x * r.d[1]) < 3 && x * r.d[0] + z * r.d[1] > 0 && x * r.d[0] + z * r.d[1] < 6 && k.p.y > r.y && k.p.y < r.y + 4;
  };
  const ground = r.side && spotOf(r, 6, 0, 9).offset(3, 0, 3);  // comeDown lands three blocks from it: past the far corner, never on a roof
  if (r.side) {
    const wrong = plan.shell.filter((k) => !good(k));
    if (wrong.length) {
      me.progress = `${r.kind}: juntando material`;
      const lack = await gatherFor(needOf(plan.shell), me);
      if (Object.keys(lack).length) return { finished: false, still_need: lack, note: 'junte isso e chame remodel sem nada: continua daqui' };
      const start = spotOf(r, 0, 1, 9);
      if (Math.hypot(start.x - bot.entity.position.x, start.z - bot.entity.position.z) > 12) await travel(start.x, null, start.z, me).catch(() => check(me));
      const lent = await lend(Object.keys(needOf(plan.shell)));
      let done;
      try { done = await raise(plan.shell, wrong, ground, me, good); } finally { await unlend(lent); }
      if (!done.finished && !plan.shell.filter((k) => !good(k)).every(shut)) return { finished: false, wrong: done.wrong, problem: done.problem, list: done.list, note: 'chame remodel sem nada: continua daqui' };
    }
    // The way in is opened last, so that the house is never open to the night.
    if (bot.entity.position.y > r.y + 4) await comeDown(me, ground);
    if (!isDoor(bot.blockAt(spotOf(r, 0, 1, 0)))) {  // it is opened from the inside
      const p = spotOf(r, 0, 1, -2);
      const inside = () => walk(new goals.GoalNear(p.x, p.y, p.z, 2), 40000);
      await inside().catch(async (e) => { check(me); if (!mine.homes.casa) throw e; await ops.home({ action: 'go', name: 'casa' }, me); await inside(); });
    }
    for (const y of [2, 1]) {
      const b = bot.blockAt(spotOf(r, 0, y, 0));
      if (b && b.boundingBox !== 'empty') { me.progress = `${r.kind}: abrindo a passagem`; await dig(b); }
    }
    r.open = true;
    save();
    for (const k of [1, 2]) for (const y of [2, 1]) {
      const p = spotOf(r, 0, y, -k);
      const b = bot.blockAt(p);
      if (!b || b.boundingBox === 'empty' || !owns(b) || /_bed$/.test(b.name) || (/chest$|^barrel$/.test(b.name) && !(await emptied(p, me)))) continue;
      await dig(b).catch(() => check(me));
      await pickUp(4, me);
    }
    for (const k of plan.shell.filter(shut).sort((a, b) => b.p.y - a.p.y)) { const b = bot.blockAt(k.p); if (b && b.boundingBox !== 'empty' && NATURAL.has(b.name)) await dig(b).catch(() => check(me)); }
    if (!isDoor(bot.blockAt(spotOf(r, 0, 1, 0)))) { me.progress = `${r.kind}: porta da passagem`; r.door = await hangDoor(spotOf(r, 0, 1, 0), spotOf(r, 0, 1, 1), me).catch(() => { check(me); return false; }); }
  }
  // What was there of the last room on this storey, unless it stays or holds something.
  const kept = [];
  for (const [x, y, z, name] of (r.old || []).sort((a, b) => b[1] - a[1])) {
    const p = new Vec3(x, y, z);
    const b = bot.blockAt(p);
    if (!b || wallless(b.name) !== name || plan.inside.some((k) => k.p.equals(p) && k.want === name)) continue;
    me.progress = `${r.kind}: tirando ${name}`;
    if (KEEPS.test(name) && !(await emptied(p, me))) { kept.push(`${name} ${key(p)}`); continue; }
    await dig(bot.blockAt(p)).catch(() => check(me));
  }
  r.old = [];
  await pickUp(8, me);
  // Its furniture: never on top of something she already keeps there.
  const open = plan.inside.filter((k) => fits(k) || empty(bot.blockAt(k.p)) || bot.blockAt(k.p).boundingBox === 'empty');
  const need = needOf(open);
  me.progress = `${r.kind}: móveis`;
  const lack = await gatherFor(need, me);
  const c = r.side ? spotOf(r, 0, 1, 2) : new Vec3((h.x1 + h.x2) >> 1, storeyOf(r, h) + 1, (h.z1 + h.z2) >> 1);
  if (c.distanceTo(bot.entity.position) > 30) await travel(c.x, c.y, c.z, me).catch(() => check(me));
  await walk(new goals.GoalNear(c.x, c.y, c.z, 1), 30000).catch(() => check(me));
  const lent = await lend(Object.keys(need));
  let why = '';
  try {
    // The far side first, so that she does not wall herself in, and what stands on something after it.
    const from = r.side ? spotOf(r, 0, 1, 0) : r.hatch ? new Vec3(r.hatch.x, h.floor - 3, r.hatch.z) : h.door;
    for (let pass = 0; pass < 3; pass++) for (const k of open.filter((q) => !fits(q)).sort((a, b) => a.p.y - b.p.y || b.p.distanceTo(from) - a.p.distanceTo(from))) {
      check(me);
      if (!count(k.want) || !solid(bot.blockAt(k.p.offset(0, -1, 0)))) continue;
      me.progress = `${r.kind}: ${open.filter(fits).length}/${open.length} móveis`;
      try { await place(k.want, k.p); } catch (e) { check(me); why = e.message; }
    }
  } finally { await unlend(lent); }
  r.cells = plan.inside.filter(fits).map((k) => [k.p.x, k.p.y, k.p.z, k.want]);
  const left = needOf(open);
  r.done = !Object.keys(left).length;
  save();
  return { finished: r.done, room: r.kind, where: whereRoom(r), furniture: `${open.filter(fits).length}/${open.length}`,
    ...(Object.keys(lack).length ? { still_need: lack } : {}), ...(!r.done && why ? { problem: why } : {}), ...(kept.length ? { kept_with_things_inside: kept } : {}),
    ...(r.side && !r.door ? { door: 'a passagem ficou sem porta: junte 6 tábuas e chame add_door nela' } : {}),
    note: r.done ? (r.kind === 'quarto' ? 'pronto: a cama vai com home_bed' : 'cômodo pronto') : 'dá para usar assim; com o que falta, chame remodel sem nada e ela completa' };
}
const whereRoom = (r) => (r.floor === 0 ? 'porão, embaixo da casa' : r.side ? `anexo no lado ${r.side}${r.step > 1 ? `, o ${r.step}º para fora` : ''}` : `andar ${r.floor}`);

// A door of hers that is not the way in of the house: between two rooms, or a second one to the outside. Kept apart, or the house would be measured from it.
const extraDoor = (p) => [0, 1].some((k) => (mine.doors || []).includes(spot(p.offset(0, -k, 0))));
function adopt(p) {
  if (!extraDoor(p)) mine.doors = [...(mine.doors || []), spot(p)];
  own(bot.blockAt(p));
  own(bot.blockAt(p.offset(0, 1, 0)));
  return p;
}
async function hangDoor(p, from, me) {
  if (isDoor(bot.blockAt(p))) return true;
  const h = readHouse();
  const name = bot.inventory.items().map((i) => i.name).find((n) => /_door$/.test(n) && n !== 'iron_door') || `${/_planks$/.test(h?.wallOf || '') ? h.wallOf.replace('_planks', '') : 'oak'}_door`;
  await bring({ [name]: 1 }, me);
  if (!count(name) && bot.game.gameMode !== 'creative') { await stock({ [name.replace('_door', '_planks')]: 6 }, me); await ops.craft({ item: name, count: 1 }, me).catch(() => check(me)); }
  if (!count(name) && bot.game.gameMode !== 'creative') return false;
  for (const y of [1, 0]) { const b = bot.blockAt(p.offset(0, y, 0)); if (b && !b.name.endsWith('air')) await dig(b); }
  await walk(new goals.GoalBlock(from.x, from.y, from.z), 20000).catch(() => check(me));  // straight in front: that is what turns it the right way
  const lent = await lend([name]);
  mine.doors = [...(mine.doors || []).filter((k) => k !== spot(p)), spot(p)];
  try { await place(name, p, 'down'); await sleep(300); } finally { await unlend(lent); }
  const ok = isDoor(bot.blockAt(p));
  if (ok) own(bot.blockAt(p.offset(0, 1, 0))); else mine.doors = mine.doors.filter((k) => k !== spot(p));
  save();
  return ok;
}
async function addDoor({ x, y, z, side }, me) {
  let p;
  let out;
  const clear = (q) => [0, 1].every((k) => bot.blockAt(q.offset(0, k, 0))?.boundingBox === 'empty');
  if (side) {
    const h = await goHome(me);
    if (!h) throw new Error('não acho a sua casa: vá até ela');
    out = sideOf(side);
    if (out[0] === h.out[0] && out[1] === h.out[1]) throw new Error('nesse lado já fica a entrada: escolha outro, ou diga x, y, z');
    const has = h.edge.map(([a, b]) => new Vec3(a, h.floor + 1, b)).find((q) => (out[0] ? q.x === (out[0] > 0 ? h.x2 : h.x1) : q.z === (out[1] > 0 ? h.z2 : h.z1)) && isDoor(bot.blockAt(q)));
    if (has) return { door: short(adopt(has)), note: 'essa parede já tem uma porta: agora você sabe dela' };
    p = new Vec3(out[0] ? (out[0] > 0 ? h.x2 : h.x1) : (h.x1 + h.x2) >> 1, h.floor + 1, out[1] ? (out[1] > 0 ? h.z2 : h.z1) : (h.z1 + h.z2) >> 1);
  } else {
    p = new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z));
    if (![p.x, p.y, p.z].every(Number.isFinite)) throw new Error('diga side (norte, sul, leste, oeste), ou x, y, z do bloco da parede, na altura dos pés');
    if (p.distanceTo(bot.entity.position) > 24) await travel(p.x, p.y, p.z, me);
    out = [[1, 0], [0, 1]].find(([a, b]) => clear(p.offset(a, 0, b)) && clear(p.offset(-a, 0, -b)));
    if (!out) throw new Error('uma porta precisa de espaço livre de 1x2 dos dois lados da parede: escolha outro ponto, ou tire o móvel da frente');
  }
  if (isDoor(bot.blockAt(p))) return { door: short(adopt(p)), note: 'já tem porta aí: agora você sabe dela' };
  if (nextDoor(p, 0)) throw new Error('isso é do outro jogador');
  if (!solid(bot.blockAt(p.offset(0, -1, 0)))) throw new Error('a porta precisa de chão embaixo: y é a altura dos pés');
  const sides = [1, -1].map((k) => p.offset(out[0] * k, 0, out[1] * k));
  for (const q of sides) {
    for (const k of [1, 0]) { const b = bot.blockAt(q.offset(0, k, 0)); if (b && b.boundingBox !== 'empty') { if (owns(b) || !NATURAL.has(b.name)) throw new Error(`tem ${b.name} na frente da porta, em ${key(b.position)}: tire antes`); await dig(b); } }
    if (gapUnder(q.x, q.y, q.z) > 1) throw new Error(`do outro lado o chão fica ${gapUnder(q.x, q.y, q.z)} blocos abaixo: faça degraus ou escolha outro ponto`);
  }
  const from = sides.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
  if (!(await hangDoor(p, from, me))) throw new Error('faltou a porta: 6 tábuas fazem 3');
  return { door: short(p), note: 'porta no lugar: você abre e fecha sozinha ao passar' };
}
const plainly = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
function sideOf(side) {
  const out = { norte: [0, -1], north: [0, -1], sul: [0, 1], south: [0, 1], leste: [1, 0], east: [1, 0], oeste: [-1, 0], west: [-1, 0] }[plainly(side)];
  if (!out) throw new Error('side: norte, sul, leste ou oeste');
  return out;
}

async function remodel({ room: want, floor, side, walls, legend }, me) {
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa: vá até ela');
  if (mine.move) throw new Error('mudança em andamento: termine a casa nova antes');
  mine.rooms = mine.rooms || [];
  const here = roomsOf(h);
  const kind = plainly(want).replace(/ /g, '_');
  if (!kind) {
    const r = here.filter((q) => !q.done).sort((a, b) => (b.at || 0) - (a.at || 0))[0];  // the one she was at
    if (r) return workRoom(r, h, me);
    return { rooms: here.map((q) => `${q.kind}: ${whereRoom(q)}`), storeys: h.storeys, kinds: ROOMS, note: 'diga room, e floor (1 é o térreo, 0 é o porão, cavado embaixo da casa) para montar num andar ou side (norte, sul, leste, oeste) para fazer um cômodo novo encostado na casa' };
  }
  if (!ROOMS.includes(kind)) throw new Error(`room: ${ROOMS.join(', ')}`);
  let r;
  if (side) {
    const out = sideOf(side);
    if (out[0] === h.out[0] && out[1] === h.out[1]) throw new Error('desse lado fica a porta de entrada: escolha outro');
    const name = COMPASS(...out);
    r = here.find((q) => q.side === name && !q.open);  // begun and not closed yet: that one goes on
    if (!r) {
      const step = here.filter((q) => q.side === name).length + 1;
      if (step > 3) throw new Error('já tem 3 cômodos para esse lado: escolha outro');
      const mid = [(h.x1 + h.x2) >> 1, (h.z1 + h.z2) >> 1];
      const wall = [out[0] ? (out[0] > 0 ? h.x2 : h.x1) : mid[0], out[1] ? (out[1] > 0 ? h.z2 : h.z1) : mid[1]];
      r = { house: key(h.door), kind, side: name, step, d: out, x: wall[0] + out[0] * 6 * (step - 1), y: h.floor, z: wall[1] + out[1] * 6 * (step - 1) };
      const b = annexBox(r);
      for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) for (let y = r.y; y <= r.y + 4; y++) {
        const p = new Vec3(x, y, z);
        const q = bot.blockAt(p);
        if (nextDoor(p, 2)) throw new Error('esse lado pega o terreno do outro jogador: escolha outro');
        if (footprint(p, 0, null) === 'horta') throw new Error('esse lado pega a sua horta: escolha outro');
        if (y > r.y && (mine.path?.tiles || []).some(([a, , c]) => a === x && c === z)) throw new Error('esse lado pega o seu caminho: escolha outro');
        if (x >= h.x1 - 1 && x <= h.x2 + 1 && z >= h.z1 - 1 && z <= h.z2 + 1 && y >= h.roof) continue;  // the eaves of the house: the new roof takes their place
        if (q && q.boundingBox !== 'empty' && !NATURAL.has(q.name) && !/_(log|leaves)$|^dirt$/.test(q.name)) throw new Error(`tem ${q.name} em ${key(p)}, onde ficaria o cômodo: tire antes, ou escolha outro lado`);
        if (/^(water|lava)$/.test(q?.name || '')) throw new Error(`tem ${q.name} em ${key(p)}: escolha outro lado`);
      }
      const front = spotOf(r, 0, 1, -1);
      if (/_bed$/.test(bot.blockAt(front)?.name || '') || (/chest$|^barrel$/.test(bot.blockAt(front)?.name || '') && !(await emptied(front, me)))) throw new Error(`tem ${bot.blockAt(front).name} encostado no meio dessa parede, por dentro, em ${key(front)}: a passagem é ali. Mude de lugar antes, ou escolha outro lado`);
      r.of = materials(kind, h).of;
      r.legs = legsFor(r);
      mine.rooms.push(r);
    }
  } else {
    const n = floor !== undefined && floor !== null && Number(floor) <= 0 ? 0 : Math.floor(clamp(floor, 1, h.storeys, [1, 2, 3].find((k) => k <= h.storeys && !here.some((q) => q.floor === k)) || 1));
    if (Math.min(h.x2 - h.x1, h.z2 - h.z1) < 6) throw new Error('a casa é pequena para um cômodo dentro: use side, ou move_house');
    const was = here.find((q) => q.floor === n);
    const drawn = n === 0 && walls ? readWalls(walls, legend, h) : n === 0 && !was?.walls ? askWalls(h) : null;
    if (was && was.kind === kind) r = was;
    else {
      r = { house: key(h.door), kind, floor: n, old: was ? [...(was.old || []), ...(was.cells || [])] : [], of: materials(kind, h).of };
      for (const k of n === 0 && was ? ['box', 'hatch', 'stone', 'walls'] : []) r[k] = was[k];  // the hole stays, only the room in it is another
      mine.rooms = mine.rooms.filter((q) => q !== was);
      mine.rooms.push(r);
    }
    if (drawn) { r.walls = drawn; r.done = false; }
  }
  save();
  return workRoom(r, h, me);
}

// ---- what she does for fun: one a day, her choice ----
// Works to choose from, each with what makes it that and not a hut on four posts.
const IDEAS = {
  "moinho de vento": "corpo de pedra que afina, topo de madeira, quatro pás de cerca e lã em cruz na frente",
  "navio encalhado": "casco curvo de tábua escura inclinado na areia, mastro quebrado, vela rasgada de lã, porão com barris",
  "dragão de pedra": "corpo em S saindo do chão em três arcos, asas de escada e laje, olhos de luz",
  "aqueduto": "arcos altos repetidos atravessando um vale, canal de água em cima",
  "anfiteatro": "meia-lua de degraus escavada na encosta com palco embaixo",
  "labirinto": "paredes de folha ou pedra de 3 de altura, uma entrada, um centro com prêmio num baú",
  "casa na árvore": "plataformas em árvores grandes ligadas por pontes de cerca e laje",
  "castelo em ruínas": "torres quebradas em alturas diferentes, parede caída, musgo e trepadeira",
  "relógio de sol": "disco de pedra de 11 com ponteiro inclinado e 12 marcas de blocos diferentes",
  "pagode": "cinco andares que diminuem, cada um com beiral virado para cima nas pontas",
  "pirâmide em degraus": "escadaria numa face, templo pequeno no topo, câmara secreta dentro",
  "balão de ar quente": "balão listrado de lã de 9 de largura com cesto de madeira preso por corrente ou cerca",
  "baleia": "corpo comprido de pedra escura com barriga clara, cauda erguida e jato de vidro; perto da água",
  "cogumelos gigantes": "grupo de quatro com alturas e cores diferentes, casinha dentro do maior",
  "ferraria": "forja aberta com chaminé alta, telhado torto, pátio de carvão e bigornas",
  "taverna": "térreo de pedra, andar de cima que avança, placas, mesas e balcão dentro",
  "biblioteca": "sala alta de estantes com mezanino e janela redonda",
  "observatório": "cúpula com fenda aberta e telescópio apontado para o céu",
  "cachoeira com gruta": "paredão com água caindo e uma sala iluminada atrás",
  "ponte coberta": "atravessa um rio de verdade, com telhado de duas águas e janelas",
  "aranha gigante": "corpo preto sobre oito patas arqueadas, teia entre duas árvores",
  "xadrez gigante": "tabuleiro de 16x16 com peças de 3 a 5 de altura no meio de uma partida",
  "círculo de pedras": "monólitos com vergas em cima, tortos, altar no meio",
  "esqueleto de dinossauro": "costelas e coluna de blocos claros meio enterradas, crânio grande",
  "porto": "cais em L, guindaste de madeira, caixas, dois barcos pequenos atracados",
  "mina abandonada": "boca com vigas quebradas num morro, trilho torto e carrinho virado, sem cavar mais que a fachada",
  "mão gigante": "mão de pedra saindo do chão com os dedos abertos",
  "árvore de cristal": "tronco de madeira clara com copa de vidro colorido e luz por dentro",
  "vinhedo": "fileiras de estacas com folhas e bagas, casa de prensa ao lado",
  "jardim japonês": "laguinho com ponte curva, pedras, torii vermelho e cerejeira",
  "torii no morro": "sequência de portais vermelhos subindo a encosta",
  "foguete": "corpo branco de 20 de altura com aletas, torre de lançamento ao lado",
  "robô caído": "robô enorme meio enterrado, um braço para cima, plantas crescendo nele",
  "mercado": "quatro barracas diferentes em volta de uma praça de piso desenhado",
  "cemitério antigo": "grade, lápides variadas, capela pequena e árvore seca",
  "viaduto de trem": "trilho sobre pilares altos com túnel numa ponta",
  "torre do relógio": "quatro mostradores no alto, sino embaixo do telhado pontudo",
  "polvo": "cabeça redonda na água rasa com tentáculos enrolados saindo em volta",
  "fortaleza de gelo": "muralhas de neve e gelo com torres pontudas; em bioma frio",
  "vila de hobbit": "portas redondas em encostas com grama no telhado e chaminé",
};
const GAZEBO = /gazebo|coreto|quiosque|pavilh[aã]o|caramanch[aã]o|p[eé]rgola|mirante coberto|tenda/i;
const lately = (what) => (mine.works || []).slice(-15).find((k) => plain(k.what) === plain(what) || plain(k.what).includes(plain(what)) || plain(what).includes(plain(k.what)));
function someIdeas(k = 5) {
  const free = Object.entries(IDEAS).filter(([n]) => !lately(n));
  for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
  return free.slice(0, k).map(([n, how]) => `${n}: ${how}`);
}
function newWork(design, what, who) {
  const old = mine.design;
  const same = old && !old.done && Math.hypot(old.x - design.x, old.z - design.z) < 24;
  if (!same && !askedFor(who)) {
    if (!what) throw new Error(`what: diga o que é a obra. Ideias: ${someIdeas(4).join(' | ')}`);
    if (GAZEBO.test(what)) throw new Error(`gazebo e coreto já tem de sobra. Faça outra coisa, por exemplo: ${someIdeas(4).join(' | ')}`);
    if (lately(what)) throw new Error(`${what} você já fez há pouco. Outra coisa: ${someIdeas(4).join(' | ')}`);
  }
  if (!same && what) mine.works = [...(mine.works || []), { what: String(what).slice(0, 60), x: design.x, z: design.z }].slice(-40);
}

// ---- the yard: her own works around the houses taken down, and the ground closed again ----
const YARD = 85;
function yardWork() {
  const c = mine.homes.casa;
  if (!c || plain(bot.game.dimension) !== 'overworld') throw new Error('só no mundo normal, com a casa marcada');
  const flat = (p, q) => Math.max(Math.abs(p.x - q.x), Math.abs(p.z - q.z));
  const way = new Set([...(mine.path?.tiles || []), ...(mine.path?.lamps || [])].flatMap(([x, , z]) => [-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => `${x + i},${z + j}`))));
  const ends = [];
  for (const t of allTracks()) {
    for (const [x, , z] of t.cells || []) for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) way.add(`${x + i},${z + j}`);
    if (t.cells?.length) for (const [x, y, z] of [t.cells[0], t.cells[t.cells.length - 1]]) ends.push(new Vec3(x, y, z));
  }
  const mouths = [mine.pit, ...(mine.mines || []), ...(mine.old_pits || [])].filter(Boolean);
  const keep = (p) => way.has(`${p.x},${p.z}`) || ends.some((e) => flat(e, p) <= 5) || mouths.some((m) => flat(m, p) <= 4) || footprint(p, 2, null) || inAnnex(p, 2) || underHome(p) || farmsHere().some((f) => inFarm(p, f, 1));
  const all = [];
  const light = [];
  for (const [k, n] of Object.entries(mine.placed)) {
    if (!k.startsWith('overworld:')) continue;
    const p = new Vec3(...k.split(':')[1].split(',').map(Number));
    if (Math.hypot(p.x - c.x, p.z - c.z) > YARD || p.y < c.y - 12 || NATURAL.has(n) && !/cobble|stone_brick|polished/.test(n) || /_sapling$|water|lava|_portal$/.test(n) || Object.hasOwn(CROPS, n) || keep(p)) continue;
    (/torch$|lantern$|_fence$|_wall$|dandelion|poppy|tulip|cornflower|_bluet|daisy|allium|lily/.test(n) ? light : all).push({ p, n });
  }
  // Lamps by themselves stay; those of a work go with it.
  const near = new Set(all.flatMap(({ p }) => { const o = []; for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) o.push(`${p.x + x},${p.z + z}`); return o; }));
  all.push(...light.filter(({ p }) => near.has(`${p.x},${p.z}`)));
  return all;
}
function groups(list, gap = 3) {
  const left = new Map(list.map((k) => [key(k.p), k]));
  const out = [];
  while (left.size) {
    const [id, first] = left.entries().next().value;
    left.delete(id);
    const g = [first];
    for (let i = 0; i < g.length; i++) for (const [q, k] of left) if (Math.abs(k.p.x - g[i].p.x) <= gap && Math.abs(k.p.z - g[i].p.z) <= gap && Math.abs(k.p.y - g[i].p.y) <= gap) { left.delete(q); g.push(k); }
    out.push(g);
  }
  return out;
}
const worthIt = (g) => g.length > 2 || g.some((k) => k.n === 'crafting_table');  // a lone block may be deep in the ground: no digging after it
async function cleanYard({ look }, me) {
  const list = groups(yardWork()).filter(worthIt);
  const about = (g) => { const n = {}; for (const k of g) n[k.n] = (n[k.n] || 0) + 1; return `${g.length} blocos em ${g[0].p.x},${g[0].p.y},${g[0].p.z}: ${Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, b]) => `${a} ${b}`).join(', ')}`; };
  if (look) return { works: list.length, blocks: list.reduce((a, g) => a + g.length, 0), list: list.map(about) };
  mine.yard = mine.yard || { holes: [] };
  save();
  let down = 0;
  const problems = [];
  const total = list.length;
  for (let turn = 1; list.length; turn++) {
    check(me);
    await bedtime(me);
    if (bot.food <= 12) await getFood(12, me).catch(() => check(me));
    const here = bot.entity.position;
    const off = (g) => Math.min(...g.map((k) => k.p.distanceTo(here)));
    list.sort((a, b) => off(a) - off(b));
    const g = list.shift();
    const what = `limpando em volta de casa, obra ${turn} de ${total}`;
    me.progress = what;
    const mid = g[g.length >> 1].p;
    if (off([...g]) > 12) await travel(mid.x, null, mid.z, me).catch((e) => { check(me); problems.push(e.message); });
    for (let pass = 0; pass < 4; pass++) {
      const left_ = g.filter((k) => bot.blockAt(k.p)?.name === k.n && mine.placed[spot(k.p)]);
      if (!left_.length) break;
      let got = 0;
      while (left_.length) {
        check(me);
        if (bot.inventory.emptySlotCount() < 3) await ops.store({}, me).catch((e) => { check(me); if (!problems.includes(e.message)) problems.push(e.message); });
        const at = bot.entity.position;
        left_.sort((a, b) => b.p.y - a.p.y || a.p.distanceTo(at) - b.p.distanceTo(at));
        const k = left_.shift();
        const b = bot.blockAt(k.p);
        if (!b || b.name !== k.n) continue;
        if (HOUSEHOLD.test(b.name)) { if (pass === 3) problems.push(`${b.name} em ${key(k.p)} ficou: guarde o que tem dentro`); if (/^(trapped_)?chest$|^barrel$|furnace$|^smoker$/.test(b.name)) continue; }
        try { await dig(b); disown(k.p); down++; got++; mine.yard.holes.push([k.p.x, k.p.y, k.p.z]); } catch (e) { check(me); }
      }
      save();
      await pickUp(10, me).catch(() => check(me));
      if (!got) break;
    }
    await closeGround(me);
  }
  for (let i = 0; i < 3 && mine.yard.holes.length; i++) await closeGround(me);
  const rest = groups(yardWork()).filter(worthIt).flat().filter((k) => bot.blockAt(k.p)?.name === k.n);
  const open = mine.yard.holes.length;
  if (!rest.length && !open) mine.yard = null;
  save();
  if (bot.inventory.emptySlotCount() < 10) await ops.store({}, me).catch(() => check(me));
  return { finished: !rest.length && !open, taken_down: down, ...(rest.length ? { left: groups(rest).map(about).slice(0, 8) } : {}), ...(open ? { holes_left: open } : {}), ...(problems.length ? { problems: [...new Set(problems)].slice(0, 5) } : {}) };
}
// What was sunk in the ground leaves a hole: earth in it, from the bottom up, and the grass grows over it by itself.
async function closeGround(me, v = mine.yard, sure = false) {  // sure: it is known to have been ground
  const far = v.holes.filter(([x, , z]) => Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z) > 40);
  const cells_ = v.holes.filter((h) => !far.includes(h)).map(([x, y, z]) => new Vec3(x, y, z)).filter((p) => empty(bot.blockAt(p)));
  const fill = [];
  for (const y of [...new Set(cells_.map((p) => p.y))].sort((a, b) => a - b)) {
    for (const g of groups(cells_.filter((p) => p.y === y).map((p) => ({ p })), 1)) {
      const list = g.map((k) => k.p);
      const earth = (p) => { const b = bot.blockAt(p); return solid(b) && NATURAL.has(b.name) && !owns(b); };
      const ring = list.flatMap((p) => SIDEWAYS.map((d) => p.plus(d))).filter((q) => !list.some((p) => p.equals(q)));
      if (sure || (ring.length && ring.filter(earth).length / ring.length > 0.5)) fill.push(...list);
    }
  }
  const todo = new Map(fill.map((p) => [key(p), [p.x, p.y, p.z, v.holes.find((h) => h[0] === p.x && h[1] === p.y && h[2] === p.z)?.[3] || 0]]));
  v.holes = [...far, ...todo.values()];  // each stays on the list until it is closed: she may be called away halfway
  save();
  if (!fill.length) return;
  me.progress = `fechando o chão, ${fill.length} buracos`;
  if (count('dirt') < fill.length) await bring({ dirt: fill.length }, me).catch(() => check(me));
  const c = mine.homes.casa || fill[0];
  const h = readHouse() || { x1: c.x - 5, x2: c.x + 5, z1: c.z - 5, z2: c.z + 5 };
  if (count('dirt') < fill.length) await dirtFor(Math.min(256, fill.length), h, me, 120).catch(() => check(me));
  if (fill[0].distanceTo(bot.entity.position) > 16) await travel(fill[0].x, null, fill[0].z, me).catch(() => check(me));
  for (const p of fill) {
    check(me);
    let done = !empty(bot.blockAt(p));
    if (!done && !count('dirt')) break;
    const h = todo.get(key(p));
    if (!done) done = await place('dirt', p).then((r) => { if (r !== false) disown(p); return r !== false; }, () => { check(me); return false; });
    if (done) v.holes = v.holes.filter((q) => q !== h); else h[3]++;
  }
  save();
}
// What a creeper blows out of the ground around where she lives is written down as it goes off, and filled again: a crater round a farm looks dug, and it stays for ever.
const BLAST_NEAR = 48;
function watchBlasts(me) {
  me._client.on('explosion', ({ center: c }) => {  // it comes before the blocks go
    if (!c || !ready || bot !== me || plain(me.game.dimension) !== 'overworld' || !Object.values(me.entities).some((e) => e.name === 'creeper' && e.position.distanceTo(c) < 4)) return;
    const homes = [...lived(), ...mine.farms.filter((f) => f.dimension === 'overworld'), mine.pit, ...(mine.mines || []), ...(mine.old_pits || [])].filter(Boolean);
    if (!homes.some((h) => Math.hypot(h.x - c.x, h.z - c.z) <= BLAST_NEAR)) return;
    const mid = new Vec3(c.x, c.y, c.z).floored();
    for (let y = 2; y <= 40; y++) { const b = me.blockAt(mid.offset(0, y, 0)); if (solid(b) && !TREE.test(b.name)) return; }  // down in a cave nobody sees it
    const was = [];
    for (let x = -6; x <= 6; x++) for (let y = -6; y <= 6; y++) for (let z = -6; z <= 6; z++) { const b = me.blockAt(mid.offset(x, y, z)); if (solid(b) && NATURAL.has(b.name) && !owns(b)) was.push(b.position); }
    setTimeout(() => {
      if (bot !== me) return;
      const gone = was.filter((p) => me.blockAt(p) && empty(me.blockAt(p)));
      if (!gone.length) return;
      mine.blasts = mine.blasts || { holes: [] };
      mine.blasts.holes = [...mine.blasts.holes, ...gone.map((p) => [p.x, p.y, p.z])].slice(-800);
      save();
    }, 1500);
  });
}
async function mendGround(me) {
  const v = mine.blasts;
  if (!v?.holes.length || night() || plain(bot.game.dimension) !== 'overworld' || bot.game.gameMode !== 'survival') return 0;
  const id = (h) => h.slice(0, 3).join();
  const was = v.holes.length;
  for (const g of groups(v.holes.map(([x, y, z]) => ({ p: new Vec3(x, y, z) })))) {
    check(me);
    if (night()) break;
    if (!v.holes.some((h) => g.some(({ p }) => id(h) === `${p.x},${p.y},${p.z}`))) continue;  // closed along with one before
    if (g[0].p.distanceTo(bot.entity.position) > 30) await travel(g[0].p.x, null, g[0].p.z, me).catch(() => check(me));
    const roofed = (p) => { for (let y = 1; y <= 40; y++) { const b = bot.blockAt(p.offset(0, y, 0)); if (solid(b) && !TREE.test(b.name)) return true; } return false; };
    v.holes = v.holes.filter(([x, y, z]) => { const p = new Vec3(x, y, z); return p.distanceTo(bot.entity.position) > 40 || !roofed(p); });  // built over since, or filled above: left as it is
    const open = () => v.holes.some((h) => g.some(({ p }) => id(h) === `${p.x},${p.y},${p.z}`));
    for (let k = 0; k < 2 && open() && !night(); k++) await closeGround(me, v, true);  // one she could not reach may do from another side
  }
  v.holes = v.holes.filter((h) => !(h[3] >= 3));  // out of reach three times over: let it be
  save();
  return was - v.holes.length;
}
const PASTIMES = { duelo: 'lutar com a outra IA', briga: 'puxar briga com um jogador', explorar: 'procurar estruturas', construir: 'uma obra a seu gosto', pescar: 'pescar', convivio: 'visitar a outra IA ou um jogador e passar um tempo junto', presente: 'levar um presente a alguém', cavalgar: 'domar um cavalo ou passear com o seu', nether: 'abrir o portal e buscar quartzo no Nether', trilho: 'fazer um trilho até a mina, ou andar nele' };
function pastimeDue() {
  if (mine.move || mine.wish || night() || mine.pastime?.n === bot.time.day) return null;
  const last = (mine.pastimes || []).slice(-3);
  return `escolha a atividade de hoje e faça com activity: ${Object.entries(PASTIMES).map(([k, t]) => `${k} (${t})`).join(', ')}${last.length ? `. Últimas: ${last.join(', ')}; varie` : ''}`;
}
// To the first blood that matters, not to the death: it ends with either one low, out of reach, or after a minute and a half.
async function spar(target, me) {
  const name = target.username;
  if (!mortal(target)) throw new Error(`${name} não está no survival`);
  if (/afk/i.test(bot.teamMap?.[name]?.name || '')) throw new Error(`${name} está AFK: não tem graça`);
  if (bot.health < 16) throw new Error('vida baixa para puxar briga: coma e espere');
  await walk(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 4), 30000).catch(() => check(me));
  say([`Bora um x1, ${name}? Até alguém ficar com pouca vida. Valendo em 3...`]);
  await sleep(3000);
  const until = Date.now() + 90000;
  target.sparring = true;
  try {
    while (Date.now() < until && target.isValid && ready) {
      check(me);
      if (bot.health <= HURT || lifeOf(target) <= HURT || target.position.distanceTo(bot.entity.position) > 24) break;
      await strike(target, 5000, me);
    }
  } finally { target.sparring = false; delete grudges[name]; truce[name] = Date.now() + (name === PEER ? 120000 : 3000); }
  const [hers, his] = [Math.round(bot.health), Math.round(lifeOf(target))];
  const end = !target.isValid ? 'ele caiu ou sumiu' : hers <= HURT ? 'você ficou com pouca vida e parou' : his <= HURT ? 'ele ficou com pouca vida: você ganhou' : 'acabou sem vencedor';
  return { against: name, end, your_health: hers, his_health: his };
}
const SIGNS = { crying_obsidian: 'portal em ruínas', bell: 'vila', spawner: 'masmorra', trial_spawner: 'câmara de desafio', chiseled_sandstone: 'templo do deserto', mossy_cobblestone: 'ruína de pedra musgosa', cobweb: 'mina abandonada', prismarine_bricks: 'monumento', suspicious_gravel: 'ruína com areia suspeita' };
async function scout(me, to) {
  if (onHer() < 4) await getFood(8, me).catch(() => check(me));
  const from = bot.entity.position.clone();
  const dim = plain(bot.game.dimension);
  mine.trips = (mine.trips || 0) + 1;
  const turn = to ? Math.atan2(to.z, to.x) : mine.trips * 2.4;  // the golden angle: every trip a new side
  const found = [];
  const ids = Object.keys(SIGNS).map((n) => bot.registry.blocksByName[n]?.id).filter((n) => n !== undefined);
  const look = async () => {
    for (const p of bot.findBlocks({ matching: ids, maxDistance: 64, count: 60 })) {
      if (p.y < 45 || nextDoor(p, 16) || mine.places.some((m) => m.dimension === dim && Math.hypot(m.x - p.x, m.z - p.z) < 64 && /^achado/.test(m.name))) continue;
      const what = SIGNS[bot.blockAt(p).name];
      ops.mark_place({ name: `achado ${what} ${p.x} ${p.z}`, ...short(p) });
      found.push({ what, ...short(p) });
      await travel(p.x, p.y, p.z, me).catch(() => check(me));
      return true;
    }
    return false;
  };
  let far = 0;
  for (let leg = 1; leg <= 12 && !night() && bot.health > HURT && onHer() + bot.food > 8 && found.length < 3; leg++) {
    check(me);
    me.progress = `explorando: ${Math.round(far)} blocos longe, ${found.length} achados`;
    if (await look()) continue;
    const at = bot.entity.position.clone();
    await travel(from.x + Math.cos(turn) * 40 * leg, null, from.z + Math.sin(turn) * 40 * leg, me).catch(() => check(me));
    far = Math.max(far, bot.entity.position.distanceTo(from));
    if (bot.entity.position.distanceTo(at) < 4) break;
  }
  await look();
  return { walked: Math.round(far), found, note: found.length ? 'marcados no seu mapa como achado: vá olhar, pode ter baú. Baú de jogador não se mexe. Para voltar, home go' : 'nada de estrutura desse lado. Para voltar, home go' };
}
async function angle(me, want) {
  await bring({ fishing_rod: 1 }, me);
  if (!count('fishing_rod')) { await bring({ string: 2, stick: 3 }, me); await ops.craft({ item: 'fishing_rod', count: 1 }, me).catch(() => check(me)); }
  if (!count('fishing_rod')) throw new Error('sem vara de pescar: 3 stick e 2 string (aranha)');
  const wet = (p) => { const b = bot.blockAt(p); return b?.name === 'water' && Number(b.getProperties().level) === 0; };
  const spot = () => {
    for (const p of bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 48, count: 1500 })) {
      if (!empty(bot.blockAt(p.offset(0, 1, 0))) || nextDoor(p, 2) || footprint(p) === 'horta') continue;
      if (![-2, -1, 0, 1, 2].every((x) => [-2, -1, 0, 1, 2].every((z) => wet(p.offset(x, 0, z))))) continue;
      for (const d of SIDEWAYS) for (const k of [3, 4, 5]) for (const y of [0, 1]) {
        const q = p.plus(d.scaled(k)).offset(0, y, 0);
        if (solid(bot.blockAt(q)) && empty(bot.blockAt(q.offset(0, 1, 0))) && empty(bot.blockAt(q.offset(0, 2, 0)))) return { p, from: q.offset(0, 1, 0) };
      }
    }
    return null;
  };
  const s = spot();
  if (!s) throw new Error('nenhum lago ou rio de 5x5 a até 48 blocos: explore até achar água e tente de lá');
  await walk(new goals.GoalBlock(s.from.x, s.from.y, s.from.z), 60000);
  const before = tally();
  let bites = 0;
  for (let cast = 0, dry = 0; bites < want && dry < 4 && !night() && cast < 40 && count('fishing_rod'); cast++) {
    check(me);
    await upkeep();
    if (bot.entity.position.floored().distanceTo(s.from) > 1.5) await walk(new goals.GoalBlock(s.from.x, s.from.y, s.from.z), 20000).catch(() => check(me));
    await bot.equip(itemNamed('fishing_rod'), 'hand');
    await bot.lookAt(s.p.offset(0.5, 1, 0.5), true);
    await sleep(300);
    me.progress = `pescando: ${bites}/${want}`;
    let timer;
    const bite = await Promise.race([bot.fish().then(() => true, () => false), new Promise((ok) => { timer = setTimeout(() => ok(null), 45000); })]);
    clearTimeout(timer);
    if (bite) { bites++; dry = 0; } else { dry++; if (bite === null) { bot.activateItem(); await sleep(300); } }
    await sleep(900);
  }
  const now = tally();
  const got = Object.fromEntries(Object.entries(now).map(([n, k]) => [n, k - (before[n] || 0)]).filter(([, k]) => k > 0));
  if (!bites) throw new Error('nada mordeu a isca aqui');
  return { bites, got };
}
// Up to someone: a player in sight, or the other AI, looked for at its house.
async function meet(name, me) {
  const who = name ? Object.keys(bot.players).find((n) => n.toLowerCase() === plain(name).toLowerCase()) : bot.players[PEER] ? PEER : null;
  if (!who) throw new Error(name ? `${plain(name)} não está online` : 'a outra IA não está online: diga name, ou escolha outra atividade');
  const seen = () => bot.players[who]?.entity;
  if (!seen() && who === PEER && NEIGHBOR[0]) { const [x1, z1, x2, z2] = NEIGHBOR[0]; await travel((x1 + x2) >> 1, null, z1 > bot.entity.position.z ? z1 - 4 : z2 + 4, me); await sleep(1500); }
  if (!seen()) throw new Error(`${who} não está por perto: use ask_tpa, ou escolha outra pessoa ou atividade`);
  for (let i = 0; i < 4 && seen() && seen().position.distanceTo(bot.entity.position) > 3; i++) { check(me); const p = seen().position; await walk(new goals.GoalNear(p.x, p.y, p.z, 2), 40000); }  // it walks too
  if (!seen() || seen().position.distanceTo(bot.entity.position) > 5) throw new Error(`não alcancei ${who}`);
  return who;
}
async function keepCompany(name, me) {
  const who = await meet(name, me);
  say([`Oi, ${who}! Vim te visitar.`]);
  for (const until = Date.now() + 25000; Date.now() < until;) {  // the players' way of being friendly: crouching and jumping at each other
    check(me);
    const e = bot.players[who]?.entity;
    if (!e || foe()) break;
    if (e.position.distanceTo(bot.entity.position) > 4) await walk(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), 8000).catch(() => check(me));
    await bot.lookAt(e.position.offset(0, 1.6, 0), true);
    for (const move of ['sneak', 'sneak', 'jump']) { bot.setControlState(move, true); await sleep(200); bot.setControlState(move, false); await sleep(200); }
    bot.swingArm('right');
    await sleep(1500);
  }
  return { with: who, note: `vocês estão juntos agora: puxe assunto com ${who} pelo nome, pergunte do que está fazendo, elogie ou zoe a casa, conte algo do seu dia, e combine algo para fazerem juntos` };
}
const PRESENT = /^(mini_|cake|cookie|pumpkin_pie|golden_apple|golden_carrot|painting|poppy|dandelion|cornflower|allium|azure_bluet|oxeye_daisy|blue_orchid|lily_of_the_valley|sunflower|peony|lilac|rose_bush|.*_tulip|.*_dye|lantern|bread|cooked_)/;
async function present(name, item, want, me) {
  const stock = () => { const all = { ...tally() }; for (const c of myChests(64)) for (const [k, n] of Object.entries(c.known?.items || {})) all[k] = (all[k] || 0) + n; return all; };
  const what = item ? plain(item) : Object.entries(stock()).filter(([k, n]) => PRESENT.test(k) && (!/^(bread|cooked_)/.test(k) || n >= 12)).sort((a, b) => /^(bread|cooked_)/.test(a[0]) - /^(bread|cooked_)/.test(b[0]))[0]?.[0];
  if (!what) throw new Error('escolha item: algo seu que a pessoa goste (flor, comida, mini bloco, ferramenta que você fez); se não tem, faça ou busque um');
  const n = Math.floor(clamp(want, 1, 64, /^(bread|cooked_)/.test(what) ? 4 : 1));
  await bring({ [what]: n }, me);
  if (!count(what)) throw new Error(`você não tem ${what} nem nos baús`);
  const who = await meet(name, me);
  say([`${who}, trouxe um presente pra você!`]);
  const r = await ops.give({ name: who, item: what, count: n }, me);
  await walk(new goals.GoalInvert(new goals.GoalNear(bot.players[who]?.entity?.position.x ?? bot.entity.position.x, bot.entity.position.y, bot.players[who]?.entity?.position.z ?? bot.entity.position.z, 4)), 4000).catch(() => check(me));  // out of the way, or she picks it up again
  await sleep(1500);
  const at = bot.players[who]?.entity?.position;
  const lies = at && Object.values(bot.entities).some((e) => e.name === 'item' && e.position.distanceTo(at) < 4);
  return { ...r, note: `diga a ${who} por que escolheu isso${lies ? ` e que o presente está no chão, em ${key(at.floored())}` : ''}` };
}
async function pastime({ kind, name, count: want, x, z, item }, me) {
  const k = plain(kind);
  if (!PASTIMES[k]) throw new Error(`activity: ${Object.keys(PASTIMES).join(', ')}`);
  const today = mine.pastimeTry?.n === bot.time.day ? mine.pastimeTry.k : 0;
  mine.pastimeTry = { n: bot.time.day, k: today + 1 };
  const done = () => { mine.pastime = { n: bot.time.day, kind: k }; mine.pastimes = [...(mine.pastimes || []), k].slice(-6); save(); };
  try {
    let out;
    if (k === 'duelo' || k === 'briga') {
      const here = (n) => bot.players[n]?.entity;
      let who = k === 'duelo' ? PEER : name && Object.keys(bot.players).find((n) => n.toLowerCase() === plain(name));
      if (k === 'briga' && !name) who = Object.keys(bot.players).filter((n) => n !== bot.username && n !== PEER && here(n) && mortal(here(n))).sort((a, b) => here(a).position.distanceTo(bot.entity.position) - here(b).position.distanceTo(bot.entity.position))[0];
      if (k === 'briga' && who === PEER) throw new Error('com a outra IA é duelo');
      if (!who || !bot.players[who]) throw new Error(k === 'duelo' ? 'a outra IA não está online: escolha outra atividade' : 'nenhum jogador à vista: peça ask_tpa para alguém online, ou escolha outra atividade');
      if (k === 'duelo' && !here(who) && NEIGHBOR[0]) { const [x1, z1, x2, z2] = NEIGHBOR[0]; await travel((x1 + x2) >> 1, null, z1 > bot.entity.position.z ? z1 - 4 : z2 + 4, me); await sleep(1500); }
      if (!here(who)) throw new Error(`${who} não está por perto: ${k === 'duelo' ? 'escolha outra atividade' : 'use ask_tpa ou escolha outra'}`);
      out = await spar(here(who), me);
    } else if (k === 'explorar') out = await scout(me, Number.isFinite(+x) && Number.isFinite(+z) && x !== undefined && z !== undefined ? { x: +x - bot.entity.position.x, z: +z - bot.entity.position.z } : null);
    else if (k === 'convivio') out = await keepCompany(name, me);
    else if (k === 'nether') out = await netherTrip({ count: want }, me);
    else if (k === 'trilho') { out = await railWork({ action: 'construir', x, z }, me); if (out.finished) out.ride = await rideCart(me).catch((e) => { check(me); return { problem: e.message }; }); }
    else if (k === 'cavalgar') {
      if (!mine.horse) out = await horseWork({ action: 'domar' }, me);
      else { const a = Math.random() * 6.28; const at = bot.entity.position; const to = { x: at.x + 70 * Math.cos(a), z: at.z + 70 * Math.sin(a) }; out = { there: await horseWork({ action: 'ir', ...to }, me), back: await horseWork({ action: 'ir', x: at.x, z: at.z }, me) }; }
    } else if (k === 'presente') out = await present(name, item, want, me);
    else if (k === 'pescar') out = await angle(me, Math.floor(clamp(want, 1, 20, 8)));
    else out = { note: 'escolhido: agora desenhe a obra inteira e faça com build_plan, num lugar plano a pelo menos 120 blocos das casas: junte material e comida e viaje até lá. Nada de gazebo nem coreto. Ela é o seu projeto até ficar pronta', ideas: someIdeas(5), size: 'pense grande: 12 a 25 blocos de lado ou de altura, três ou mais materiais, um contorno que se reconhece de longe' };
    done();
    return { activity: k, ...out };
  } catch (e) { check(me); if (today >= 3) done(); throw e; }  // four that did not work are enough for a day
}

// ---- her house: what is inside, the way in, and what is missing, worked out from the blocks and never by the model ----
const FURNITURE = /chest$|barrel$|furnace$|smoker$|_table$|_bed$|fence|_gate$|ladder$|torch$|lantern$|bookshelf$|_sign$|composter$|trapdoor$|hopper$|dispenser$|crafter$|_carpet$|anvil$|grindstone$|stonecutter$|cauldron$|brewing_stand$|jukebox$|flower_pot$|^potted_/;
const built = (b) => !!b && (/_door$|glass/.test(b.name) || (b.boundingBox === 'block' && !NATURAL.has(b.name) && !b.name.endsWith('_leaves') && !FURNITURE.test(b.name) && (!/_(log|stem)$/.test(b.name) || owns(b))));
const solid = (b) => !!b && b.boundingBox === 'block';
const FACING = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
const COMPASS = (dx, dz) => (dz < 0 ? 'norte' : dz > 0 ? 'sul' : dx < 0 ? 'oeste' : 'leste');

function myDoors() {
  const dim = `${plain(bot.game.dimension)}:`;
  return Object.entries(mine.placed).filter(([k, n]) => k.startsWith(dim) && /_door$/.test(n)).map(([k]) => new Vec3(...k.split(':')[1].split(',').map(Number)))
    .filter((p) => { const b = bot.blockAt(p); return b && /_door$/.test(b.name) && b.getProperties().half !== 'upper'; });
}

// The house around the door nearest to `ref`: a box of walls, its storeys and its roof. null when none is in sight.
function readHouse(ref = bot.entity.position) {
  let best = null;
  for (const d of myDoors().filter((p) => !(mine.doors || []).includes(spot(p))).sort((a, b) => a.distanceTo(ref) - b.distanceTo(ref)).slice(0, 4)) {
    const seen = new Set([`${d.x},${d.z}`]);
    const next = [[d.x, d.z]];
    const part = (b) => built(b) && !/_(head|skull|slab|wall|banner|chain|bars|rod|bulb|candle|stairs)$|^(flower_pot|potted_.*|chain|quartz_.*|chiseled_quartz_block|cut_copper|decorated_pot|bell|cauldron|campfire)$/.test(b.name);  // what stands by the house is not the house
    const wall = (x, z) => part(bot.blockAt(new Vec3(x, d.y, z))) || part(bot.blockAt(new Vec3(x, d.y + 1, z)));
    let [x1, x2, z1, z2] = [d.x, d.x, d.z, d.z];
    while (next.length && seen.size < 600) {
      const [x, z] = next.pop();
      for (let i = -1; i <= 1; i++) for (let k = -1; k <= 1; k++) {
        const id = `${x + i},${z + k}`;
        if (seen.has(id) || Math.abs(x + i - d.x) > 16 || Math.abs(z + k - d.z) > 16 || !wall(x + i, z + k)) continue;
        seen.add(id);
        next.push([x + i, z + k]);
        x1 = Math.min(x1, x + i); x2 = Math.max(x2, x + i); z1 = Math.min(z1, z + k); z2 = Math.max(z2, z + k);
      }
    }
    // One she built from her own drawing is no bigger than the drawing, whatever was put against it since.
    const b = mine.houses.find((k) => k.size && d.x > k.x && d.x < k.x + k.size - 1 && d.z > k.z && d.z < k.z + k.size - 1);
    if (b) { x1 = Math.max(x1, b.x + 1); z1 = Math.max(z1, b.z + 1); x2 = Math.min(x2, b.x + b.size - 2); z2 = Math.min(z2, b.z + b.size - 2); }
    if (x2 - x1 < 3 || z2 - z1 < 3) continue;
    best = { door: d, x1, x2, z1, z2, floor: d.y - 1 };
    break;
  }
  if (!best) return null;
  const h = best;
  h.edge = [];
  h.inner = [];
  for (let x = h.x1; x <= h.x2; x++) for (let z = h.z1; z <= h.z2; z++) (x === h.x1 || x === h.x2 || z === h.z1 || z === h.z2 ? h.edge : h.inner).push([x, z]);
  const full = (cells_, y) => cells_.filter(([x, z]) => solid(bot.blockAt(new Vec3(x, y, z))) || built(bot.blockAt(new Vec3(x, y, z)))).length / cells_.length;
  h.walls = [];
  h.slabs = [];
  for (let y = h.floor + 1; y < h.floor + 24; y++) {
    const floor_ = h.inner.filter(([x, z]) => { const b = bot.blockAt(new Vec3(x, y, z)); return (solid(b) || built(b)) && !FURNITURE.test(b.name); }).length / h.inner.length;  // a small room full of furniture is not a floor
    if (floor_ >= 0.5) h.slabs.push(y); else if (full(h.edge, y) >= 0.4) h.walls.push(y); else break;
  }
  if (!h.walls.length) return null;
  const top = h.walls[h.walls.length - 1];
  h.roof = top + 1;
  h.slabs = h.slabs.filter((y) => y < top);  // floors between storeys; what is above the last wall is the roof
  h.storeys = 1 + h.slabs.length;
  h.out = h.door.x === h.x1 ? [-1, 0] : h.door.x === h.x2 ? [1, 0] : h.door.z === h.z1 ? [0, -1] : [0, 1];
  const common = (list, but) => {
    const n = {};
    for (const p of list) { const b = bot.blockAt(p); if (solid(b) && !NATURAL.has(b.name) && !FURNITURE.test(b.name) && !/glass|_door$|_(log|stem)$/.test(b.name)) n[b.name] = (n[b.name] || 0) + 1; }
    return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k]) => k)[0] || but;
  };
  const at = (cells_, ys) => ys.flatMap((y) => cells_.map(([x, z]) => new Vec3(x, y, z)));
  h.wallOf = common(at(h.edge, h.walls), 'oak_planks');
  h.floorOf = common(at(h.inner, [h.floor]), h.wallOf);
  h.roofOf = common(at([...h.edge, ...h.inner], [h.roof]), h.wallOf);
  return h;
}

const within = (h, p) => p.x > h.x1 && p.x < h.x2 && p.z > h.z1 && p.z < h.z2 && p.y > h.floor && p.y < h.roof;

// The cells a person walks through at a door: one on each side, two high.
function doorway(d, out, n = 1) {
  const cells_ = [];
  for (let i = 1; i <= n; i++) for (const s of [1, -1]) for (const y of [0, 1]) cells_.push(d.offset(out[0] * i * s, y, out[1] * i * s));
  return cells_;
}
const blocksDoor = (p) => myDoors().find((d) => d.distanceTo(p) < 3 && doorway(d, FACING[bot.blockAt(d).getProperties().facing] || [0, 1]).some((c) => c.equals(p)));

function houseGaps(h) {
  const gaps = [];
  const add = (x, y, z, kind, want) => { const p = new Vec3(x, y, z); const b = bot.blockAt(p); if (!solid(b) && !(b && /_door$|glass|ladder$/.test(b.name))) gaps.push({ p, kind, want }); };
  const all = [...h.edge, ...h.inner];
  const ladder = (x, y, z) => [0, -1].some((k) => bot.blockAt(new Vec3(x, y + k, z))?.name === 'ladder');
  for (const [x, z] of all) add(x, h.floor, z, 'piso', h.floorOf);
  const ways = openings();  // into the rooms put against it
  for (const y of h.walls) for (const [x, z] of h.edge) if (!(x === h.door.x && z === h.door.z && y <= h.door.y + 1) && !ways.some((w) => w.x === x && w.y === y && w.z === z)) add(x, y, z, 'parede', h.wallOf);
  for (const y of h.slabs) for (const [x, z] of all) if (!ladder(x, y, z)) add(x, y, z, 'andar', h.floorOf);
  for (const [x, z] of all) add(x, h.roof, z, 'teto', h.roofOf);
  return gaps;
}

function houseReport(h) {
  const gaps = houseGaps(h);
  const missing = {};
  const need = {};
  for (const g of gaps) { missing[g.kind] = (missing[g.kind] || 0) + 1; need[g.want] = (need[g.want] || 0) + 1; }
  const things = { inside: [], outside: [] };
  for (let x = h.x1 - 5; x <= h.x2 + 5; x++) for (let z = h.z1 - 5; z <= h.z2 + 5; z++) for (let y = h.floor; y <= h.roof; y++) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (b && /chest$|barrel$|furnace$|smoker$|crafting_table$|_bed$/.test(b.name) && (!/_bed$/.test(b.name) || b.getProperties().part === 'foot')) things[within(h, b.position) ? 'inside' : 'outside'].push(`${b.name} ${key(b.position)}`);
  }
  const names = (re, cells_, ys) => ys.flatMap((y) => cells_.map(([x, z]) => bot.blockAt(new Vec3(x, y, z))?.name || '')).filter((n) => re.test(n)).length;
  const blocked = doorway(h.door, h.out).filter((p) => solid(bot.blockAt(p)));
  const pit = !solid(bot.blockAt(h.door.offset(h.out[0], -1, h.out[1]))) && !solid(bot.blockAt(h.door.offset(h.out[0], -2, h.out[1])));
  const todo = [];
  if (blocked.length || pit) todo.push('a entrada está bloqueada: repair_house');
  if (gaps.length) todo.push('tem buraco: repair_house');
  if (!names(/_bed$/, h.inner, h.walls)) todo.push('sem cama dentro: furnish');
  if (!names(/chest$|barrel$/, h.inner, h.walls)) todo.push('sem baú dentro: furnish');
  if (names(/torch$|lantern$/, h.inner, h.walls) < h.storeys) todo.push('escura: furnish torch');
  if (!names(/glass/, h.edge, h.walls)) todo.push('sem janela: repair_house com glass no inventário (areia assada)');
  return {
    door: short(h.door), entrance_side: COMPASS(...h.out), walls: { x1: h.x1, x2: h.x2, z1: h.z1, z2: h.z2 }, inside: { x1: h.x1 + 1, x2: h.x2 - 1, z1: h.z1 + 1, z2: h.z2 - 1, y: h.floor + 1 },
    ...((d) => (d.length ? { other_doors: d } : {}))(h.edge.map(([x, z]) => new Vec3(x, h.floor + 1, z)).filter((q) => !q.equals(h.door) && isDoor(bot.blockAt(q))).map(key)), storeys: h.storeys, roof_y: h.roof, made_of: h.wallOf, entrance: blocked.length ? { blocked_by: blocked.map((p) => `${bot.blockAt(p).name} ${key(p)}`) } : pit ? 'buraco na frente da porta' : 'livre',
    ...(roomsOf(h).length ? { rooms: roomsOf(h).map((r) => `${r.kind}: ${whereRoom(r)}${r.done ? '' : ', incompleto: remodel'}`) } : {}), missing, need, things_inside: things.inside, things_outside: things.outside, todo: todo.length ? todo : ['completa'],
  };
}

// One line about it for every turn.
function whereabouts() {
  const h = readHouse();
  if (!h) return {};
  const p = bot.entity.position.floored();
  const gaps = houseGaps(h).length;
  const away = Math.round(h.door.distanceTo(bot.entity.position));
  return { house: `${within(h, p) ? `você está DENTRO da casa, andar ${1 + h.slabs.filter((y) => y < p.y).length}` : inAnnex(p) ? 'você está DENTRO de um cômodo anexo da casa' : 'você está FORA da casa'}; porta em ${key(h.door)}, no lado ${COMPASS(...h.out)}, a ${away} blocos; ${gaps ? `faltam ${gaps} blocos (repair_house)` : 'sem buracos'}` };
}

// Planks come from her logs when they run short. What is still missing, by name.
async function stock(need, me) {
  const short_ = {};
  const logs = Object.keys(need).filter((n) => n.endsWith('_planks')).map((n) => n.replace('_planks', '_log'));
  await bring(need, me);
  await bring(Object.fromEntries(logs.map((l) => [l, (need[l] || 0) + Math.ceil(Math.max(0, need[l.replace('_log', '_planks')] - count(l.replace('_log', '_planks'))) / 4)])), me);
  for (const [name, n] of Object.entries(need)) {
    const log = name.endsWith('_planks') && ['log', 'stem'].map((s) => name.replace('_planks', `_${s}`)).find((l) => count(l));
    const spare = log ? count(log) - (need[log] || 0) : 0;
    if (count(name) < n && spare > 0) await ops.craft({ item: name, count: Math.min(256, 4 * spare, n - count(name)) }, me).catch(() => check(me));
    if (count(name) < n) short_[name] = n - count(name);
  }
  return short_;
}

async function mendHouse(me) {
  const h = readHouse();
  if (!h) throw new Error('não acho casa sua com porta por perto: vá até ela, ou faça uma com build_house');
  if (h.door.distanceTo(bot.entity.position) > 20) await travel(h.door.x, h.door.y, h.door.z, me);
  const inside = h.door.offset(-h.out[0] * 2, 0, -h.out[1] * 2);
  const cleared = [];
  me.progress = 'abrindo a entrada';
  for (const p of doorway(h.door, h.out)) { const b = bot.blockAt(p); if (solid(b)) { cleared.push(b.name); await dig(b); } }
  const step = h.door.offset(h.out[0], -1, h.out[1]);
  if (!solid(bot.blockAt(step)) && !solid(bot.blockAt(step.offset(0, -1, 0)))) for (const n of ['dirt', 'cobblestone', h.floorOf]) if (count(n)) { await place(n, step).catch(() => check(me)); break; }
  const gaps = houseGaps(h);
  const need = {};
  for (const g of gaps) need[g.want] = (need[g.want] || 0) + 1;
  const short_ = await stock(need, me);
  let done = 0;
  let why = '';
  for (const kind of ['piso', 'parede', 'andar', 'teto']) {
    // Corners first and the middle last: with that order everything can be seen from inside when its turn comes.
    const rim = (p) => (p.x === h.x1 || p.x === h.x2 ? 0 : 1) + (p.z === h.z1 || p.z === h.z2 ? 0 : 1);
    let left = gaps.filter((g) => g.kind === kind);
    if (left.length && kind !== 'piso') await walk(new goals.GoalNear(inside.x, inside.y, inside.z, 1), 15000).catch(() => check(me));
    for (let pass = 0; pass < 5 && left.length; pass++) {
      const later = [];
      while (left.length) {
        check(me);
        const at = bot.entity.position;
        left.sort((a, b) => a.p.y - b.p.y || rim(a.p) - rim(b.p) || a.p.distanceTo(at) - b.p.distanceTo(at));
        const g = left.shift();
        me.progress = `${kind}, ${done}/${gaps.length}`;
        if (!count(g.want)) { why = `acabou ${g.want}`; continue; }
        try { const b = bot.blockAt(g.p); if (!empty(b)) await dig(b); if (await place(g.want, g.p)) done++; else later.push(g); } catch (e) { check(me); why = e.message; later.push(g); }
      }
      if (later.length && pass && later.length === me.stuck) break;
      me.stuck = later.length;
      left = later;
    }
  }
  // A window in the middle of each wall without the door, if there is glass.
  let windows = 0;
  const glass = ['glass', 'glass_pane'].find((n) => count(n));
  const [mx, mz] = [(h.x1 + h.x2) >> 1, (h.z1 + h.z2) >> 1];
  if (glass) for (const p of [new Vec3(h.x1, h.door.y + 1, mz), new Vec3(h.x2, h.door.y + 1, mz), new Vec3(mx, h.door.y + 1, h.z1), new Vec3(mx, h.door.y + 1, h.z2)]) {
    const b = bot.blockAt(p);
    if (!count(glass) || !b || b.name !== h.wallOf || p.distanceTo(h.door) < 1.5) continue;
    try { await dig(b); if (await place(glass, p)) windows++; } catch (e) { check(me); why = e.message; }
  }
  await pickUp(8, me);
  const now = readHouse(h.door);
  return { fixed: done, ...(cleared.length ? { entrance_cleared: cleared } : {}), ...(windows ? { windows } : {}), ...(Object.keys(short_).length ? { still_need: short_ } : {}), ...(why ? { problem: why } : {}), house: now ? houseReport(now) : null };
}

// Where a piece of furniture goes: against a wall of a storey (the ground floor if none is named), off the way in, far from the door.
function roomFor(h, high, floor = 1) {
  const ys = baseOf(h, floor);
  const way = [...doorway(h.door, h.out, 2), h.door];
  return h.inner.map(([x, z]) => new Vec3(x, ys, z)).filter((p) => empty(bot.blockAt(p)) && empty(bot.blockAt(p.offset(0, 1, 0))) && solid(bot.blockAt(p.offset(0, -1, 0)))
    && !way.some((w) => w.x === p.x && w.z === p.z) && !SIDEWAYS.some((f) => bot.blockAt(p.plus(f))?.name === 'ladder' || openings().some((o) => o.equals(p.plus(f)))) && SIDEWAYS.some((f) => { const q = p.plus(f).offset(0, high ? 1 : 0, 0); return solid(bot.blockAt(q)) && onEdge(h, q); }))
    .sort((a, b) => b.distanceTo(h.door) - a.distanceTo(h.door));
}

// ---- chests in the house: rows along the walls, in pairs and two high, facing the room, on any storey ----
const PLAIN_CHEST = /^(trapped_)?chest$/;
const nameAt = (p) => bot.blockAt(p)?.name || '';
const baseOf = (h, s) => (s === 0 ? h.floor - CELLAR : s === 1 ? h.floor : h.slabs[s - 2]) + 1;
const floorsOf = (h) => [...(roomsOf(h).some((r) => r.floor === 0 && r.done) ? [0] : []), ...Array.from({ length: h.storeys }, (_, i) => i + 1)];
const floorAt = (h, p) => floorsOf(h).find((s) => p.y >= baseOf(h, s) && p.y < baseOf(h, s) + 3 && p.x > h.x1 && p.x < h.x2 && p.z > h.z1 && p.z < h.z2);
const pickFloor = (h, floor) => {
  if (floor === undefined || floor === null) return null;
  const s = Math.floor(Number(floor));
  if (!floorsOf(h).includes(s)) throw new Error(`floor: a sua casa tem os andares ${floorsOf(h).join(', ')} (1 é o térreo, 0 o porão)`);
  return s;
};
// The cells people walk through on a storey: at the doors, around the ladder, in front of what opens.
function keptFree(h, s, fronts = true) {
  const y = baseOf(h, s);
  const out = new Set();
  const add = (x, z) => out.add(`${x},${z}`);
  for (const [x, z] of h.edge) {
    const p = new Vec3(x, y, z);
    if (!isDoor(bot.blockAt(p)) && !openings().some((o) => o.equals(p))) continue;
    const f = SIDEWAYS.find((k) => x + k.x > h.x1 && x + k.x < h.x2 && z + k.z > h.z1 && z + k.z < h.z2);
    if (f) for (const k of [1, 2, 3]) add(x + f.x * k, z + f.z * k);
  }
  for (const [x, z] of h.inner) {
    if ([-1, 0, 1].some((k) => nameAt(new Vec3(x, y + k, z)) === 'ladder')) { add(x, z); for (const f of SIDEWAYS) add(x + f.x, z + f.z); }
    for (const k of [0, 1]) {
      const b = bot.blockAt(new Vec3(x, y + k, z));
      const face = b && /chest$|furnace$|^smoker$/.test(b.name) && FACING[b.getProperties().facing];
      if (face && fronts) add(x + face[0], z + face[1]);
    }
  }
  return out;
}
const chestFace = (p) => { const f = FACING[bot.blockAt(p).getProperties().facing]; return new Vec3(f[0], 0, f[1]); };
const onEdge = (h, q) => q.x === h.x1 || q.x === h.x2 || q.z === h.z1 || q.z === h.z2;
const wallBehind = (h, q) => { const b = bot.blockAt(q); return onEdge(h, q) && solid(b) && !/_door$|glass/.test(b.name) && !openings().some((o) => o.equals(q)); };
const inPlan = (h, p) => roomsOf(h).some((r) => (r.cells || []).some(([x, y, z, want]) => x === p.x && y === p.y && z === p.z && want && want !== 'air'));
const walkable = (p) => !solid(bot.blockAt(p)) && !solid(bot.blockAt(p.offset(0, 1, 0)));

// Is this chest of hers standing where a chest goes? Its back to a wall of the house, the room open in front of it, its lid free, nobody's way through.
function chestFits(h, p, s = floorAt(h, p), ways = keptFree(h, s, false)) {
  if (inPlan(h, p)) return true;
  const f = chestFace(p);
  const y = baseOf(h, s);
  if (p.y > y + 1 || (p.y === y + 1 && !PLAIN_CHEST.test(nameAt(p.offset(0, -1, 0))))) return false;
  return wallBehind(h, p.minus(f)) && walkable(new Vec3(p.x + f.x, y, p.z + f.z)) && (!solid(bot.blockAt(p.offset(0, 1, 0))) || PLAIN_CHEST.test(nameAt(p.offset(0, 1, 0)))) && !ways.has(`${p.x},${p.z}`);
}

// Where the next chests go, best first: { p, side (of the wall), face, stand, floor }.
function chestPlaces(h, floor = null, not = new Set()) {
  const rows = [];
  const good = {};
  for (const s of floor === null ? floorsOf(h) : [floor]) {
    const y = baseOf(h, s);
    const ways = keptFree(h, s);
    good[s] = 0;
    for (const [side, f] of Object.entries(SIDES).filter(([k]) => k !== 'up' && k !== 'down')) {
      const alongX = f.z !== 0;
      const line = [];
      for (let t = (alongX ? h.x1 : h.z1) + 2; t <= (alongX ? h.x2 : h.z2) - 2; t++) line.push(alongX ? new Vec3(t, y, f.z < 0 ? h.z1 + 1 : h.z2 - 1) : new Vec3(f.x < 0 ? h.x1 + 1 : h.x2 - 1, y, t));
      const here = (p) => PLAIN_CHEST.test(nameAt(p)) && chestFace(p).equals(f.scaled(-1));
      const half = (p) => here(p) && bot.blockAt(p).getProperties().type !== 'single';
      const front = (p) => new Vec3(p.x - f.x, y, p.z - f.z);
      const free = (p) => empty(bot.blockAt(p)) && !wet(p) && empty(bot.blockAt(p.offset(0, 1, 0))) && wallBehind(h, p.plus(f)) && walkable(front(p)) && !ways.has(`${p.x},${p.z}`) && !inPlan(h, p) && !not.has(key(p));
      const has = line.filter(here).length;
      good[s] += has;
      // Pairs, out of the stretches between the double chests already there.
      const pairs = (cells_, can) => {
        const out = [];
        for (let i = 0; i < cells_.length; i++) {
          const [a, b] = [cells_[i], cells_[i + 1]];
          const ok = (p) => p && !half(p) && (here(p) || can(p));
          if (!ok(a)) continue;
          if (ok(b)) { out.push([a, b]); i++; } else out.push([a]);
        }
        return out;
      };
      const low = pairs(line, (p) => free(p) && solid(bot.blockAt(p.offset(0, -1, 0))));
      const high = pairs(line.map((p) => p.offset(0, 1, 0)), (p) => free(p) && here(p.offset(0, -1, 0)));
      const todo = [...low.map((q) => [q, 0]), ...high.map((q) => [q, 1])].flatMap(([q, up]) => q.filter((p) => !here(p)).map((p) => ({ p, side, face: Object.keys(FACING).find((k) => FACING[k][0] === -f.x && FACING[k][1] === -f.z), stand: front(p), floor: s, up, lone: q.length < 2 })));
      if (todo.length) rows.push({ s, has, room: todo.filter((k) => !k.lone).length, todo });
    }
  }
  // Two pairs by the door, then the storeys above that have no room of their own, the others, the cellar.
  const busy = (s) => roomsOf(h).some((r) => r.floor === s);
  const rank = (s) => (s === 1 ? (good[1] < 4 ? 0 : 4) : s === 0 ? 3 : busy(s) ? 2 : 1);
  const lists = rows.sort((a, b) => rank(a.s) - rank(b.s) || a.s - b.s || b.has - a.has || b.room - a.room);
  return [...lists.flatMap((r) => r.todo.filter((k) => !k.lone)), ...lists.flatMap((r) => r.todo.filter((k) => k.lone))];
}

async function putChest(h, floor, me) {
  const not = new Set();
  let why = floor === null ? 'não sobrou parede livre para baú em nenhum andar' : `não sobrou parede livre para baú no andar ${floor}`;
  for (let k = 0; k < 6; k++) {
    check(me);
    const s = chestPlaces(h, floor, not)[0];
    if (!s) break;
    try {
      for (let turn = 0; turn < 2; turn++) {
        if (s.stand.distanceTo(bot.entity.position) > 20) await travel(s.stand.x, s.stand.y, s.stand.z, me);
        await walk(new goals.GoalBlock(s.stand.x, s.stand.y, s.stand.z), 30000);
        if (!(await place('chest', s.p, s.side))) throw new Error('não deu para pôr o baú');
        await sleep(250);
        if (bot.blockAt(s.p).getProperties().facing === s.face) return { placed: 'chest', at: short(s.p), floor: s.floor, inside: true };
        await dig(bot.blockAt(s.p));  // it looks at a wall: once more
        await pickUp(4, me);
      }
      why = 'o baú ficou virado para o lado errado';
    } catch (e) { check(me); why = e.message; }
    not.add(key(s.p));
  }
  throw new Error(why);
}

// Her chests in the house that stand anywhere: in the middle of the room, in the way, the wrong way round.
function strayChests(h) {
  const out = [];
  for (const s of floorsOf(h)) {
    const ways = keptFree(h, s, false);
    for (const [x, z] of h.inner) for (const k of [0, 1, 2]) {
      const p = new Vec3(x, baseOf(h, s) + k, z);
      const b = bot.blockAt(p);
      if (!b || !PLAIN_CHEST.test(b.name) || !owns(b) || !chestSpot(p).equals(p)) continue;
      const halves = [p, ...SIDEWAYS.map((f) => p.plus(f)).filter((q) => PLAIN_CHEST.test(nameAt(q)) && chestSpot(q).equals(p))];
      if (halves.some((q) => !chestFits(h, q, s, ways))) out.push({ p, halves, s });
    }
  }
  return out;
}

// What she carries beyond `base` goes into the chests that stand well, and into new ones when those are full.
async function stash(base, h, me) {
  const over = () => Object.entries(tally()).filter(([n, c]) => n !== 'chest' && c > (base[n] || 0));
  for (let k = 0; k < 6 && over().length; k++) {
    const bad = new Set(strayChests(h).map((c) => key(c.p)));
    for (const c of myChests(64).filter((q) => floorAt(h, q.p) !== undefined && !bad.has(key(q.p)) && (q.known?.free ?? 27) > 0)) {
      if (!over().length) return;
      const extra = Object.fromEntries(over().map(([n, c_]) => [n, c_ - (base[n] || 0)]));
      await openChest(c.p, me, async (box) => {
        for (const i of slotsOf(box).filter(Boolean)) {
          if (!(extra[idOf(i)] > 0)) continue;
          if (!box.slots.slice(0, box.inventoryStart).some((x) => !x)) break;
          extra[idOf(i)] -= i.count;
          await click(i.slot, 0, 1);
        }
      }).catch((e) => { check(me); if (!AWAY.test(e.message)) throw e; });
    }
    if (!over().length) return;
    if (!count('chest')) await ops.craft({ item: 'chest', count: 1 }, me);
    await putChest(h, null, me);
  }
  if (over().length) throw new Error('não coube tudo nos baús');
}

// The stray ones, one by one: emptied into those that stand well, and only then taken down and put in the row.
async function tidyChests(me) {
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa');
  const first = strayChests(h).length;
  if (!first) return { finished: true, note: 'todos os baús já estão no lugar' };
  me.limit += 30 * 60000;
  if (bot.inventory.emptySlotCount() < 12) await ops.store({}, me).catch(() => check(me));
  let moved = 0;
  let why = '';
  const skip = new Set();
  for (;;) {
    check(me);
    const next = strayChests(h).filter((c) => !skip.has(key(c.p))).sort((a, b) => (mine.chests[spot(a.p)]?.free ?? 0) - (mine.chests[spot(b.p)]?.free ?? 0)).reverse()[0];  // the emptiest first: it becomes the next one in the row
    if (!next) break;
    me.progress = `arrumando os baús, ${moved}/${first}`;
    try {
      for (let more = 1, trip = 0; more && trip < 12; trip++) {
        if (bot.inventory.emptySlotCount() < 4) throw new Error('sem espaço no inventário: guarde ou jogue fora o que sobra');
        const base = tally();
        more = await openChest(next.p, me, async (box) => {
          for (const i of box.containerItems()) { if (slotsOf(box).filter((q) => !q).length < 3) break; await click(i.slot, 0, 1); }
          return box.containerItems().length;
        });
        await stash(base, h, me);
        if (more && trip === 11) throw new Error(`o baú em ${key(next.p)} não esvaziou`);
      }
      for (const q of next.halves) if (PLAIN_CHEST.test(nameAt(q))) await dig(bot.blockAt(q));
      delete mine.chests[spot(next.p)];
      save();
      await pickUp(5, me);
      moved++;
    } catch (e) { check(me); why = e.message; skip.add(key(next.p)); if (/^sem espaço|falta/.test(why)) break; }
  }
  const left = strayChests(h).length;
  return { finished: !left, moved, ...(left ? { still_out_of_place: left, problem: why } : {}), spare_chests: count('chest') };
}

async function furnishWith(name, me, floor) {
  const h = readHouse();
  if (!h) throw new Error('não acho casa sua com porta por perto: vá até ela, ou faça uma com build_house');
  const s = pickFloor(h, floor);
  if (name === 'chest') return putChest(h, s, me);
  const torch = /torch$|lantern$/.test(name);
  if (/_bed$/.test(name)) {
    const c = new Vec3((h.x1 + h.x2) >> 1, baseOf(h, s ?? 1), (h.z1 + h.z2) >> 1);
    await travel(c.x, c.y, c.z, me);
    await walk(new goals.GoalNear(c.x, c.y, c.z, 1), 15000);
    const foot = await layBed();
    mine.bed = short(foot);
    save();
    return { placed: name, at: mine.bed, inside: within(h, foot) };
  }
  const lit = h.inner.flatMap(([x, z]) => h.walls.map((y) => new Vec3(x, y, z))).filter((p) => /torch$|lantern$/.test(bot.blockAt(p)?.name || ''));
  const spots = roomFor(h, torch, s ?? 1);
  if (torch && lit.length) spots.sort((a, b) => Math.min(...lit.map((l) => l.distanceTo(b))) - Math.min(...lit.map((l) => l.distanceTo(a))));
  let why = 'não sobrou lugar encostado na parede';
  for (const c of spots.slice(0, 5)) {
    check(me);
    const p = torch ? c.offset(0, 1, 0) : c;
    if (p.distanceTo(bot.entity.position) > 20) await travel(p.x, p.y, p.z, me);
    try { if (await place(name, p)) return { placed: name, at: short(p), inside: true }; } catch (e) { check(me); why = e.message; }
  }
  throw new Error(why);
}

// ---- a new house, drawn here: she only picks place, size and wood ----
function drawHouse(m) {
  const W = m.size - 2;  // walls; the roof goes one over them
  const [x1, z1] = [m.x + 1, m.z + 1];
  const [x2, z2] = [x1 + W - 1, z1 + W - 1];
  const mid = W >> 1;
  const log = m.wood.replace('_planks', /crimson|warped/.test(m.wood) ? '_stem' : '_log');
  const stages = [];
  for (let s = 0; s < m.floors; s++) {
    const y0 = m.y + 4 * s;
    const cells_ = new Map();
    const set = (x, y, z_, want, half) => { const z = m.north ? 2 * m.z + m.size - 1 - z_ : z_; cells_.set(`${x},${y},${z}`, { p: new Vec3(x, y, z), want, ...(half ? { half } : {}) }); };  // north: the same house, its door on the other side
    const slab = (y, hole) => { for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) if (!(hole && x === x1 + 1 && z === z1 + 1)) set(x, y, z, m.wood); };
    if (!s) slab(y0, false);
    for (let y = y0 + 1; y <= y0 + 3; y++) for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) {
      const [ex, ez] = [x === x1 || x === x2, z === z1 || z === z2];
      const middle = (ex && !ez && (z === z1 + mid - (W > 5 ? 1 : 0) || z === z1 + mid + (W > 5 ? 1 : 0))) || (ez && !ex && x === x1 + mid && (z === z1 || s));
      set(x, y, z, ex && ez ? log : ex || ez ? (middle && y === y0 + 2 && m.glass ? 'glass' : m.wood) : null);
    }
    if (!s) { set(x1 + mid, y0 + 1, z2, m.door); set(x1 + mid, y0 + 2, z2, m.door, true); }
    if (m.torch) { set(x2 - 1, y0 + 2, z1 + 1, 'torch'); set(x2 - 1, y0 + 2, z2 - 1, 'torch'); }
    const last = s === m.floors - 1;
    if (last && m.torch && m.size > 7) {  // on the roof too, or they come down from it: one on the top and one near each corner
      const top = (m.size - 1) >> 1;
      set(m.x + top, y0 + 4 + top, m.z + top, 'torch');
      for (const x of [m.x, m.x + m.size - 1]) for (const z of [m.z, m.z + m.size - 1]) set(x, y0 + 5, z, 'torch');
    }
    if (last) for (let k = 0; m.size - 2 * k > 2; k++) for (let x = m.x + k; x < m.x + m.size - k; x++) for (let z = m.z + k; z < m.z + m.size - k; z++) set(x, y0 + 4 + k, z, m.roof);
    else { slab(y0 + 4, true); for (let y = y0 + 1; y <= y0 + 4; y++) set(x1 + 1, y, z1 + 1, 'ladder'); }
    stages.push([...cells_.values()]);
  }
  return stages;
}

// A stage is done for good once the next one stands on it: her furniture in the free space is not an error.
// Nor is earth left under a wall, closed in on every side: nobody sees it, and nobody can reach it.
const stands = (k) => fits(k) || (!k.want && FURNITURE.test(bot.blockAt(k.p)?.name || '')) || (!!k.want && fullCube(bot.blockAt(k.p)) && !openFaces(k.p).length);

async function growHouse(args, me) {
  const at_ = [args.x, args.z].every((v) => v !== undefined && v !== null && Number.isFinite(+v)) && { x: +args.x, z: +args.z };
  const there = at_ && mine.houses.find((k) => at_.x >= k.x - 3 && at_.x <= k.x + k.size + 2 && at_.z >= k.z - 3 && at_.z <= k.z + k.size + 2);
  if (there) mine.home = there;
  if (!there && (!mine.home || args.new || (at_ && mine.home.roofed))) {
    if (mine.houses.length >= HOUSES && mine.home) throw new Error(`você já tem ${HOUSES} casas, o máximo`);
    const size = Math.floor(clamp(args.size, 5, 11, 9)) | 1;
    let spot_ = { x: Math.floor(+args.x), z: Math.floor(+args.z), ground_y: Math.floor(+args.y) };
    if (![spot_.x, spot_.z, spot_.ground_y].every(Number.isFinite)) {
      spot_ = openGround(size, 3);
    }
    for (const [x, z] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1], [size >> 1, size >> 1]]) { const by = footprint(new Vec3(spot_.x + x, spot_.ground_y + 1, spot_.z + z), 1); if (by) throw new Error(`esse lugar pega ${by === 'vizinha' ? 'o terreno do outro jogador' : `a sua ${by}`}: chame sem posição, que eu acho outro`); }
    const kinds = [...new Set(bot.inventory.items().map((i) => i.name).filter((n) => /_planks$|_(log|stem)$/.test(n)).map((n) => n.replace(/^stripped_/, '').replace(/_(log|stem)$/, '_planks')))];
    const worth = (k) => count(k) + 4 * (count(k.replace('_planks', '_log')) + count(k.replace('_planks', '_stem')));
    const wood = plain(args.wood) || kinds.sort((a, b) => worth(b) - worth(a))[0] || 'oak_planks';
    if (!/_planks$/.test(wood) || !bot.registry.blocksByName[wood]) throw new Error('wood: um tipo de tábua, ex. oak_planks');
    const roof = plain(args.roof) || wood;
    if (!bot.registry.blocksByName[roof]) throw new Error(`${roof} não é um bloco`);
    mine.home = { x: spot_.x, y: spot_.ground_y, z: spot_.z, size, floors: Math.floor(clamp(args.floors, 1, 3, 1)), wood, roof, door: wood.replace('_planks', '_door'), north: plain(args.door_side) === 'norte', glass: args.glass, torch: args.torch };
    mine.houses.push(mine.home);
    save();
    if (args.only_plan) return { finished: false };
  }
  const m = mine.home;
  if (args.floors && !args.new && Math.floor(clamp(args.floors, 1, 3, 1)) > m.floors && !m.roofed) m.floors = Math.floor(clamp(args.floors, 1, 3, 1));
  if (m.roofed && !mine.move) { if (mine.houses.length) mine.home = mine.houses[0]; save(); return { finished: true, corner: short(new Vec3(m.x, m.y, m.z)), note: 'essa casa já está pronta: repair_house conserta, remodel muda os cômodos' }; }
  if (m.glass === undefined) m.glass = count('glass') >= 6 * m.floors;
  if (m.torch === undefined) m.torch = count('torch') >= 2;
  save();
  const stages = drawHouse(m);
  const c = new Vec3(m.x, m.y, m.z);
  if (c.distanceTo(bot.entity.position) > 24) await travel(m.x + (m.size >> 1), m.y + 1, m.north ? m.z - 1 : m.z + m.size, me);
  const i = stages.findIndex((cells_) => cells_.some((k) => !stands(k)));
  if (i < 0) { m.roofed = true; if (!mine.move) mine.home = mine.houses[0]; save(); return { finished: true, corner: short(c), note: 'casa pronta: agora furnish com cama, baú, fornalha, crafting_table e torch' }; }
  const wrong = stages[i].filter((k) => !stands(k));
  const need = {};
  for (const k of wrong) if (k.want && !k.half) need[k.want] = (need[k.want] || 0) + 1;
  if (need[m.door] && !count(m.door)) { need[m.wood] = (need[m.wood] || 0) + 6; }
  const lacking = bot.game.gameMode === 'creative' ? {} : await stock(need, me);
  if (lacking[m.door]) { await ops.craft({ item: m.door, count: 1 }, me).catch(() => check(me)); if (count(m.door)) delete lacking[m.door]; }
  if (lacking.ladder) { await ops.craft({ item: 'ladder', count: lacking.ladder }, me).catch(() => check(me)); if (count('ladder') >= need.ladder) delete lacking.ladder; }
  if (Object.keys(lacking).length) return { finished: false, storey: i + 1, corner: short(c), still_need: lacking, note: 'junte isso e chame build_house de novo: ela continua daqui' };
  const lent = await lend(Object.keys(need));
  try {
    const r = await raise(stages[i], wrong, c, me, stands);
    return { ...r, storey: i + 1, of: m.floors, corner: short(c), note: r.finished && i + 1 === m.floors ? 'casa pronta: agora furnish com cama, baú, fornalha, crafting_table e torch' : 'chame build_house de novo para continuar' };
  } finally { await unlend(lent); }
}

// ---- light: hostile mobs only appear where no block gives light, so no such spot is left on or around the house ----
const LAMPS = { torch: 14, wall_torch: 14, lantern: 15, jack_o_lantern: 15, glowstone: 15 };
function darkSpots(h, r = 12) {
  const lamps = bot.findBlocks({ point: h.door, matching: Object.keys(LAMPS).map((n) => bot.registry.blocksByName[n].id), maxDistance: r + 24, count: 400 });
  const out = [];
  for (let x = h.x1 - r; x <= h.x2 + r; x++) for (let z = h.z1 - r; z <= h.z2 + r; z++) for (let y = h.floor + 6; y >= h.floor - 5; y--) {
    const p = new Vec3(x, y, z);
    if (!fullCube(bot.blockAt(p))) continue;
    const up = p.offset(0, 1, 0);
    if (!empty(bot.blockAt(up)) || wet(up) || (x >= h.x1 - 1 && x <= h.x2 + 1 && z >= h.z1 - 1 && z <= h.z2 + 1 && y > h.floor)) break;
    // What the server says, or what a lamp nearby gives: the number comes a moment after a new torch.
    if (!(bot.world.getBlockLight(up) > 0) && !lamps.some((l) => Math.abs(l.x - x) + Math.abs(l.y - y - 1) + Math.abs(l.z - z) < 13)) out.push(up);
    break;
  }
  return out;
}

async function lightUp(me) {
  const h = readHouse();
  if (!h) return { note: 'sem casa por perto' };
  let placed = 0;
  let why = '';
  const no = new Set();
  const way = [...doorway(h.door, h.out, 6)];
  for (let i = 0; i < 40; i++) {
    check(me);
    const dark = darkSpots(h);
    me.progress = `iluminando em volta da casa: ${placed} tochas, ${dark.length} lugares escuros`;
    const spots = dark.filter((p) => !no.has(key(p)) && !way.some((w) => w.x === p.x && w.z === p.z) && !/farmland|leaves/.test(bot.blockAt(p.offset(0, -1, 0)).name) && !nextDoor(p, 1) && footprint(p, 0, null) !== 'horta');
    if (!spots.length) return { torches: placed, dark_left: dark.length, ...(why ? { problem: why } : {}) };
    if (!count('torch')) {
      await bring({ torch: 32 }, me);
      if (!count('torch')) { await bring({ coal: 6, stick: 6 }, me); await ops.craft({ item: 'torch', count: Math.min(24, 4 * Math.max(1, count('coal') + count('charcoal'))) }, me).catch((e) => { check(me); why = e.message; }); }
      if (!count('torch')) return { torches: placed, dark_left: dark.length, still_need: 'carvão e gravetos para tochas' };
    }
    // The one that lights the most dark ground, the nearest of those.
    const at = bot.entity.position;
    const gain = (p) => dark.reduce((n, q) => n + (Math.abs(p.x - q.x) + Math.abs(p.y - q.y) + Math.abs(p.z - q.z) < 11 ? 1 : 0), 0);
    const pick = spots.filter((_, k) => spots.length < 120 || k % Math.ceil(spots.length / 120) === 0).map((p) => [gain(p), p]).sort((a, b) => b[0] - a[0] || a[1].distanceTo(at) - b[1].distanceTo(at))[0][1];
    try { if (await place('torch', pick)) placed++; else no.add(key(pick)); } catch (e) { check(me); why = e.message; no.add(key(pick)); }
  }
  return { torches: placed, dark_left: darkSpots(h).length };
}

// ---- moving: a new house first, then everything she keeps in the old one, then the old one goes. Goes on where it stopped. ----
const HOUSEHOLD = /^(trapped_)?chest$|^barrel$|furnace$|^smoker$|^crafting_table$|_bed$/;
const tally = () => bot.inventory.items().reduce((o, i) => ({ ...o, [idOf(i)]: (o[idOf(i)] || 0) + i.count }), {});
const atHome = (p, m = mine.home) => p.x >= m.x && p.x < m.x + m.size && p.z >= m.z && p.z < m.z + m.size;

async function stepIn(me) {
  const m = mine.home;
  const z = m.north ? m.z + 3 : m.z + m.size - 4;
  await travel(m.x + (m.size >> 1), m.y + 1, z, me);
  await walk(new goals.GoalNear(m.x + (m.size >> 1), m.y + 1, z, 1), 15000);
}

// What she carries beyond `base` goes into the chests of the new house, with one more chest whenever they are full.
async function unpack(base, me) {
  for (let k = 0; k < 8; k++) {
    await stepIn(me);
    const over = () => Object.entries(tally()).filter(([n, c]) => n !== 'chest' && c > (base[n] || 0));
    for (const c of myChests(40).filter((x) => atHome(x.p) && (x.known?.free ?? 27) > 0)) {
      if (!over().length) return;
      const extra = Object.fromEntries(over().map(([n, c_]) => [n, c_ - (base[n] || 0)]));
      await openChest(c.p, me, async (box) => {
        for (const s of slotsOf(box).filter(Boolean)) {
          if (!(extra[idOf(s)] > 0)) continue;
          if (!box.slots.slice(0, box.inventoryStart).some((x) => !x)) break;
          extra[idOf(s)] -= s.count;
          await click(s.slot, 0, 1);
        }
      });
    }
    if (!over().length) return;
    if (!count('chest')) await ops.craft({ item: 'chest', count: 1 }, me);
    await stepIn(me);
    await furnishWith('chest', me);
  }
  throw new Error('os baús da casa nova não deram conta');
}

function oldThings(o) {
  const out = [];
  for (let x = o.x1 - 8; x <= o.x2 + 8; x++) for (let z = o.z1 - 8; z <= o.z2 + 8; z++) for (let y = o.floor; y <= o.roof; y++) {
    const p = new Vec3(x, y, z);
    const b = bot.blockAt(p);
    if (b && HOUSEHOLD.test(b.name) && !atHome(p) && ((x > o.x1 && x < o.x2 && z > o.z1 && z < o.z2) || owns(b))) out.push(p);
  }
  return out;
}

// Once a night: home, bed, and on with it in the morning.
async function bedtime(me) {
  const v = mine.move || mine.yard;
  if (!night() || v.slept === bot.time.day) return;
  v.slept = bot.time.day;
  if (mine.homes.casa && mine.bed && Math.hypot(mine.bed.x - bot.entity.position.x, mine.bed.z - bot.entity.position.z) > 40) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
  await ops.sleep({}, me).catch(() => check(me));
}

// The wood of the whole house at once, from wherever such trees stand: in sight, or in the woods she was told of.
async function fetchLogs(log, n, me) {
  const id = bot.registry.blocksByName[log].id;
  const site = new Vec3(mine.home.x, mine.home.y, mine.home.z);
  const tree = () => bot.findBlocks({ matching: id, maxDistance: 96, count: 400 }).find((p) => mayDig(bot.blockAt(p)) && !owns(bot.blockAt(p)) && !nextDoor(p, 1));
  let got = 0;
  for (let empty_ = 0; got < n && empty_ < 3 && bot.inventory.emptySlotCount() > 1;) {
    check(me);
    await bedtime(me);
    let t = tree();
    const w = mine.move.woods;
    if (!t && w) { await travel(w.x, null, w.z, me); await sleep(1500); t = tree(); }
    if (!t) break;
    if (t.distanceTo(bot.entity.position) > 30) await travel(t.x, null, t.z, me).catch(() => check(me));
    me.progress = `madeira da casa nova: ${got}/${n} toras`;
    const r = await ops.collect({ block: log, count: Math.min(32, n - got) }, me);
    got += r.got;
    if (!r.got) empty_++;
  }
  if (site.distanceTo(bot.entity.position) > 70 && mine.homes.casa) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
  return got;
}

async function moveHouse(args, me) {
  const w = (s) => { me.progress = s; };
  const fed = async () => { if (onHer() < 3 && bot.food <= 12) await getFood(12, me).catch(() => check(me)); };
  if (!mine.move) {
    if (args.x !== undefined) { mine.wish = args; save(); } else args = mine.wish || args;  // broken off before it began, the routine still knows what was asked
    await fed();
    const h = await goHome(me);
    if (!h) throw new Error('não acho a sua casa atual: vá até ela');
    await ops.store({}, me).catch(() => check(me));
    const floors = Math.floor(clamp(args.floors, 1, 3, 3));
    if (inStock(/^torch$/) < 2 * floors + 5) { await bring({ coal: 3, stick: 3 }, me); await ops.craft({ item: 'torch', count: 2 * floors + 5 }, me).catch(() => check(me)); }
    const kinds = bot.registry.blocksArray.filter((b) => /^(oak|birch|spruce|jungle|acacia|dark_oak|cherry|pale_oak|mangrove)_log$/.test(b.name));
    const worth = (b) => inStock(new RegExp(`^${b.name.replace('_log', '_planks')}$`)) + 4 * inStock(new RegExp(`^${b.name}$`)) + 4 * Math.min(200, bot.findBlocks({ matching: b.id, maxDistance: 96, count: 400 }).filter((p) => !owns(bot.blockAt(p)) && !nextDoor(p)).length);
    const wood = plain(args.wood) || kinds.map((b) => [worth(b), b.name.replace('_log', '_planks')]).sort((a, b) => b[0] - a[0])[0][1];
    const was = mine.home;
    const old = { x1: h.x1, x2: h.x2, z1: h.z1, z2: h.z2, floor: h.floor, roof: h.roof };
    mine.home = null;
    try {
      await growHouse({ ...args, wood, floors, size: args.size || 11, torch: inStock(/^torch$/) >= 2 * floors + 5, glass: inStock(/^glass$/) >= 6 * floors, only_plan: true }, me);
    } catch (e) { mine.home = was; save(); throw e; }
    mine.houses = [mine.home, ...mine.houses.filter((k) => k !== was && k !== mine.home)];
    mine.move = { old, stage: 'obra', woods: args.woods };
    mine.wish = null;
    save();
  }
  const v = mine.move;
  const o = v.old;
  try {
    let stuck = 0;
    while (v.stage === 'obra') {
      check(me);
      await bedtime(me);
      await fed();
      const r = await growHouse({}, me);
      if (mine.home.roofed) { v.stage = 'baús'; save(); break; }
      if (r.finished) { stuck = 0; continue; }
      if (!r.still_need) { if (++stuck > 3) throw new Error(r.problem || `faltam ${r.wrong} blocos que não consigo pôr`); continue; }
      const m = mine.home;
      const log = m.wood.replace('_planks', '_log');
      if (r.still_need.torch) m.torch = false;
      if (r.still_need.glass) m.glass = false;
      const logs = (r.still_need[log] || 0) + Math.ceil(((r.still_need[m.wood] || 0) + (r.still_need.ladder || 0) * 2) / 4);
      if (!logs) continue;
      // For all the storeys still to come, not just this one.
      const open_ = drawHouse(m).flat().filter((k) => k.want && !stands(k));
      const whole = open_.filter((k) => k.want === log).length - inStock(new RegExp(`^${log}$`)) + Math.ceil((open_.filter((k) => k.want === m.wood).length + 12 - inStock(new RegExp(`^${m.wood}$`))) / 4);
      const got = await fetchLogs(log, Math.max(logs, whole), me);
      if (!got && ++stuck > 2) throw new Error(`não acho mais ${log} por perto para a casa nova: ande até um bosque de ${log} e traga umas ${logs}`);
      if (got) stuck = 0;
    }
    if (v.stage === 'baús') {
      for (let things = oldThings(o), tries = 0; things.length && tries < 4; things = oldThings(o), tries++) {
        // Chests first, the bed by day.
        for (const p of things.sort((a, b) => (CHEST.test(bot.blockAt(b)?.name) ? 1 : 0) - (CHEST.test(bot.blockAt(a)?.name) ? 1 : 0))) {
          check(me);
          const name = bot.blockAt(p)?.name || '';
          if (!HOUSEHOLD.test(name)) continue;  // the other half went with the first
          w(`mudança: ${name}`);
          if (CHEST.test(name)) for (let more = 1, trip = 0; more && trip < 8; trip++) {
            const base = tally();
            more = await openChest(p, me, async (box) => {
              for (const i of box.containerItems()) { if (slotsOf(box).filter((s) => !s).length < 2) break; await click(i.slot, 0, 1); }
              return box.containerItems().length;
            });
            await unpack(base, me);
          }
          if (p.distanceTo(bot.entity.position) > 7) await travel(p.x, p.y, p.z, me).catch(() => check(me));
          const base = tally();
          await dig(bot.blockAt(p));
          await pickUp(6, me);
          await stepIn(me);
          const item = /_bed$/.test(name) ? name : name.replace('trapped_', '');
          if (count(item)) await furnishWith(item, me);
          await unpack({ ...base, [item]: 99 }, me);  // what a furnace had inside
        }
      }
      if (oldThings(o).some((p) => CHEST.test(bot.blockAt(p)?.name || ''))) throw new Error('ainda tem baú na casa velha');
      await stepIn(me);
      await ops.home({ action: 'set', name: 'casa' }, me).catch(() => check(me));
      v.stage = 'desmonte';
      save();
    }
    if (v.stage === 'desmonte') {
      await travel((o.x1 + o.x2) >> 1, o.floor + 1, o.z2 + 3, me).catch(() => check(me));
      const inside = (p) => p.x >= o.x1 && p.x <= o.x2 && p.z >= o.z1 && p.z <= o.z2;
      const standing = () => {
        const out = [];
        for (let y = o.roof + 6; y >= o.floor; y--) for (let x = o.x1 - 1; x <= o.x2 + 1; x++) for (let z = o.z1 - 1; z <= o.z2 + 1; z++) {
          const p = new Vec3(x, y, z);
          const b = bot.blockAt(p);
          if (b && !b.name.endsWith('air') && !atHome(p) && footprint(p, 0, null) !== 'horta' && (owns(b) || (inside(p) && (built(b) || /torch$|lantern$|ladder$|_carpet$/.test(b.name))) || /_planks$|_stairs$|_slab$/.test(b.name))) out.push(p);
        }
        return out;
      };
      const all = standing().length;
      for (let pass = 0, before = Infinity; pass < 6; pass++) {
        const left_ = standing();
        if (!left_.length || left_.length >= before) break;
        before = left_.length;
        while (left_.length) {
          check(me);
          const at = bot.entity.position;
          left_.sort((a, b) => b.y - a.y || a.distanceTo(at) - b.distanceTo(at));
          const b = bot.blockAt(left_.shift());
          w(`desmontando a casa velha, ${all - left_.length}/${all}`);
          if (b && !b.name.endsWith('air')) await dig(b).catch(() => check(me));
        }
        await pickUp(12, me);
      }
      const holes = [];
      for (let x = o.x1; x <= o.x2; x++) for (let z = o.z1; z <= o.z2; z++) { const p = new Vec3(x, o.floor, z); if (empty(bot.blockAt(p)) && solid(bot.blockAt(p.offset(0, -1, 0)))) holes.push(p); }
      w('tapando o buraco da casa velha');
      if (holes.length) await bring({ dirt: holes.length }, me);
      while (holes.length && count('dirt')) {
        check(me);
        const at = bot.entity.position;
        holes.sort((a, b) => a.distanceTo(at) - b.distanceTo(at));
        await place('dirt', holes.shift()).catch(() => check(me));
      }
      v.rest = standing().filter((p) => !/^(dirt|grass_block)$/.test(bot.blockAt(p).name)).length;  // the earth that fills the hole is no leftover
      v.holes = holes.length;
      v.stage = 'luz';
      save();
    }
    if (v.stage === 'luz') {
      await stepIn(me);
      const light = await lightUp(me);
      mine.move = null;
      save();
      await stepIn(me);
      await ops.store({}, me).catch(() => check(me));
      return { moved: true, light, new_house: houseReport(readHouse()), old_house: v.rest ? `sobraram ${v.rest} blocos` : 'desmontada', ...(v.holes ? { holes_left: v.holes } : {}) };
    }
  } catch (e) {
    if (mine.move && !me.cancelled) { mine.move.next = Date.now() + 8 * 60000; save(); }
    throw e;
  }
}

// ---- her graves: fetched by herself, before anything else, without the model ----
const PASSIVE = new Set(['status', 'nearby', 'inventory', 'find_block', 'look_around', 'view', 'find_flat', 'mark_place', 'block_at', 'vanilla_recipe', 'house', 'wait', 'stop', 'look_at', 'chests', 'mine_map', 'escort', 'escort_end']);
let carrying = 0;
const night = () => bot.time.timeOfDay >= 12500 && bot.time.timeOfDay < 23400;
const fetching = () => !!job && !job.done && (job.name === 'lápide' || job.name === 'ajudar') && job.auto;
const busyWith = () => (job.name === 'ajudar' ? 'você está indo junto com o outro buscar a lápide, isso vem antes: use wait' : 'você está buscando a sua lápide sozinha, isso vem antes: use wait');

// A grave only when she came back with nothing: some servers let a player keep what it had.
async function afterDeath(me, p, dimension) {
  for (let i = 0; i < 40 && bot === me && !(me.health > 0); i++) await sleep(250);
  await sleep(1500);
  if (bot === me && !me.inventory.items().length) noteGrave(p, dimension);
}
function noteGrave(p, dimension) {
  if (!mine.graves.some((g) => g.dimension === dimension && Math.hypot(g.x - p.x, g.y - p.y, g.z - p.z) < 2)) mine.graves.push({ ...p, dimension, tries: 0, next: 0 });
  // Killed on the way to a grave, twice in a row: the next time it is not alone (see withPeer).
  if (mine.fell >= 2) for (const g of mine.graves) { g.tries = Math.min(g.tries, 3); g.next = Date.now() + Math.min(mine.fell - 1, 10) * 60000; }
  save();
}

async function openGrave(me, at) {
  const there = at || bot.entity.position;
  const grave = bot.nearestEntity((e) => e.name === 'interaction' && e.position.distanceTo(there) <= (at ? 4 : 24));
  if (!grave) throw new Error('não vejo lápide por perto');
  await walk(new goals.GoalNear(grave.position.x, grave.position.y, grave.position.z, 2), 25000).catch((e) => { check(me); if (grave.position.distanceTo(bot.entity.position) > 5.5) throw e; });
  await bot.lookAt(grave.position.offset(0, 0.5, 0), true);
  const said = [];
  const hear = (text, position) => { if (position === 'system') said.push(String(text).slice(0, 120)); };
  bot.on('messagestr', hear);
  const ways = [() => bot.activateEntityAt(grave, grave.position.offset(0, 0.5, 0)), () => bot.activateEntity(grave), () => bot.attack(grave), () => bot.attack(grave)];
  let tried = 0;
  try { for (const way of ways) { if (!grave.isValid) break; tried++; await way(); await sleep(800); } } finally { bot.removeListener('messagestr', hear); }
  return { opened: !grave.isValid, tried, picked: await pickUp(6, me), worn: await dress().catch(() => []), distance: Math.round(bot.entity.position.distanceTo(grave.position)), ...(said.length ? { server_said: said.slice(0, 3) } : {}) };
}

// The open shaft over a deep grave: its highest cell with a wall beside it to pour water on.
function shaftOver(p) {
  const top = Math.min(p.y + 100, Math.floor(bot.entity.position.y) + 2);
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
    let best = null;
    for (let y = p.y + 1; y <= top; y++) {
      const c = new Vec3(p.x + dx, y, p.z + dz);
      if (!empty(bot.blockAt(c)) || wet(c)) break;
      if (SIDEWAYS.some((d) => solid(bot.blockAt(c.plus(d))))) best = c;
    }
    if (best && best.y - p.y >= 8) return best;
  }
  return null;
}
// Down a shaft inside poured water: nothing to fall from.
let sinking = '';  // 'down' in the water, not broken off for air; then 'bottom', where she does not float back up
async function waterDown(c, p, me) {
  await walk(new goals.GoalGetToBlock(c.x, c.y, c.z), 90000);
  await ops.water({ action: 'pour', ...short(c), flow: true }, me);
  await sleep(300 * Math.min(40, c.y - p.y));  // the water takes a quarter of a second a block to get down
  const self = bot;
  sinking = 'down';
  try {
    for (const until = Date.now() + 40000; Date.now() < until && bot === self && bot.entity.position.y > p.y + 1.2;) {
      check(me);
      const at = bot.entity.position;
      const inside = Math.abs(at.x - c.x - 0.5) < 0.18 && Math.abs(at.z - c.z - 0.5) < 0.18;
      await bot.lookAt(new Vec3(c.x + 0.5, at.y + (inside ? -2 : 1.6), c.z + 0.5), true);
      bot.setControlState('forward', !inside);
      bot.setControlState('sneak', at.y < c.y - 0.5);  // crouched on the rim she would not step off it
      await sleep(inside ? 250 : 60);
    }
  } finally { sinking = 'bottom'; if (bot === self) bot.clearControlStates(); }
}
// A staircase of her own down to the depth of the grave, begun far enough to arrive beside it.
async function stairsTo(p, me) {
  const b = mine.pit?.bottom;
  if (b && Math.hypot(b.x - p.x, b.z - p.z) < 60 && await intoMine(me).catch(() => { check(me); return false; })) {  // by her own mine, and on from there
    const at = bot.entity.position;
    if (at.y > p.y + 2) await descend(Math.abs(p.x - at.x) > Math.abs(p.z - at.z) ? (p.x > at.x ? 'east' : 'west') : p.z > at.z ? 'south' : 'north', p.y, me);
    return;
  }
  const deep = Math.floor(bot.entity.position.y) - p.y;
  const free = Object.entries(LINE).map(([side, [x, z]]) => ({ side, q: new Vec3(p.x - x * (deep + 2), p.y, p.z - z * (deep + 2)) }))
    .filter(({ q }) => { const top = new Vec3(q.x, Math.floor(bot.entity.position.y), q.z); return !footprint(top, 2) && waterTop(q.x, q.z, top.y) === null; })
    .sort((a, b_) => a.q.distanceTo(bot.entity.position) - b_.q.distanceTo(bot.entity.position))[0];
  if (!free) return;
  await travel(free.q.x, null, free.q.z, me);
  const top = bot.entity.position.floored();
  if (deep > 8 && mine.homes.casa) {  // she leaves by /home: the ground is closed again over her
    const [x, z] = LINE[free.side];
    const lid = [1, 2, 3, 4].map((i) => top.offset(x * i, -1, z * i)).filter((q) => solid(bot.blockAt(q)));
    await ops.stairs_down({ to_y: top.y - 4, toward: free.side }, me);
    for (const q of lid) { const n = ['dirt', 'cobblestone'].find((k) => count(k)); if (n && empty(bot.blockAt(q))) await place(n, q).catch(() => check(me)); }
  }
  await ops.stairs_down({ to_y: p.y, toward: free.side }, me);
}

// Fit to go for a grave: life, food, a sword and something on her chest, made first if need be. Gives back what is still missing.
async function armUp(me, quick = false) {
  me.progress = 'me preparando para a lápide';
  const meals = () => bot.inventory.items().filter(edible).reduce((n, i) => n + i.count, 0);
  if (!bestOf('sword') && bot.inventory.emptySlotCount() > 5) await ops.kit({ name: 'tools' }, me).catch(() => check(me));
  if (['sword', 'shield', 'chestplate', 'leggings', 'helmet', 'boots'].some((k) => !bestOf(k))) await ops.gear({}, me).catch(() => check(me));
  await dress().catch(() => check(me));
  if (!quick && meals() < 6) await ops.get_food({ count: 8 }, me).catch(() => check(me));
  for (const t = Date.now(); (bot.health < 19 || bot.food < 18) && Date.now() - t < (quick ? 45000 : 150000);) {
    check(me);
    if (bot.food < 20) await eat().catch(() => {});
    await sleep(1500);
  }
  return [bestOf('sword') ? '' : 'espada', bestOf('chestplate') ? '' : 'peitoral (cobre serve: 8 copper_ingot)', meals() >= 3 ? '' : 'comida', bot.health >= 17 ? '' : 'vida'].filter(Boolean);
}
// ---- the two AIs, together for a grave that killed one of them twice: he calls, and the other's body goes along whatever it was doing ----
let mate = null;       // who is going with her now
let called = false;
let misses = 0;
let escortOver = false;
const HELP_WAIT = 6 * 60000;
const entityOf = (name) => bot?.players[name]?.entity || null;
async function withPeer(me) {
  if (mine.homes.casa && bot.entity.position.distanceTo(new Vec3(mine.homes.casa.x, mine.homes.casa.y, mine.homes.casa.z)) > 30) await ops.home({ action: 'go', name: 'casa' }, me, true).catch(() => check(me));
  called = true;
  misses = 0;
  send({ event: 'help', n: mine.fell });
  for (const t = Date.now(); Date.now() - t < HELP_WAIT;) {
    check(me);
    me.progress = `esperando ${PEER} para irmos juntos`;
    if (!bot.players[PEER]) return false;
    if (Date.now() - t > 4000 && entityOf(PEER)?.position.distanceTo(bot.entity.position) < 7) { mate = PEER; return true; }
    await upkeep();
    await sleep(500);
  }
  return false;
}
// Never far ahead of the one who came to help.
async function together(me) {
  if (!mate) return;
  for (const t = Date.now(); Date.now() - t < 20000;) {
    check(me);
    const e = entityOf(mate);
    if (e && e.position.distanceTo(bot.entity.position) < 9) return;
    await upkeep();
    await sleep(400);
  }
  if (++misses >= 3) mate = null;  // dead or lost on the way
}
async function helpOut(name, me) {
  escortOver = false;
  if (mine.homes.casa && (below() || !entityOf(name) || bot.entity.position.y < mine.homes.casa.y - 12)) await ops.home({ action: 'go', name: 'casa' }, me, true).catch(() => check(me));
  await armUp(me, true);
  let lost = Date.now();
  let killed = 0;
  while (!escortOver && Date.now() - lost < 30000) {
    check(me);
    me.progress = `indo com ${name} buscar a lápide`;
    const e = entityOf(name);
    if (!e) { await sleep(500); continue; }
    lost = Date.now();
    await upkeep();
    const mob = bot.nearestEntity((x) => hostile(x) && !NOT_WORTH_FIGHTING.has(x.name) && x.name !== 'creeper' && !((x.spared || 0) > Date.now()) && (x.position.distanceTo(e.position) < 9 || x.position.distanceTo(bot.entity.position) < 9) && sees(x));
    if (mob && bot.health > HURT) { if (await strike(mob, 9000, me)) killed++; continue; }
    if (e.position.distanceTo(bot.entity.position) > 3.5) await walk(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), 8000).catch(() => check(me));
    else await sleep(300);
  }
  if (mine.homes.casa && bot.entity.position.distanceTo(new Vec3(mine.homes.casa.x, mine.homes.casa.y, mine.homes.casa.z)) > 24) await ops.home({ action: 'go', name: 'casa' }, me, true).catch(() => check(me));
  return { helped: name, killed };
}

async function fetchGraves(me) {
  try { return await toGraves(me); } finally { mate = null; if (called) { called = false; send({ event: 'helped' }); } }
}
async function toGraves(me) {
  const got = [];
  const later = [];
  let fit = false;
  for (;;) {
    check(me);
    const here = bot.entity.position;
    const g = dueGrave(here);
    if (!g) break;
    const p = new Vec3(g.x, g.y, g.z);
    // Far or deep, never as she came back to life: fit first, and after two deaths on the way not alone.
    if (!fit && !inNether() && (p.y < here.y - 12 || p.distanceTo(here) > 40) && (!mine.homes.casa || Math.abs(here.y - mine.homes.casa.y) < 8)) {
      const began = Date.now();
      me.left = false;
      me.limit += 15 * 60000;
      const wait = (min) => { for (const x of mine.graves) x.next = Math.max(x.next, Date.now() + min * 60000); save(); };
      const lacks = await armUp(me);
      if (lacks.length) { wait(15); later.push(`ainda não fui: falta ${lacks.join(', ')}. Arrume isso, que eu vou sozinha buscar`); break; }
      if (mine.fell >= 2) {
        if (PEER && bot.players[PEER]) {
          if (!(await withPeer(me))) { wait(3); later.push(`chamei ${PEER} para ir junto e ainda não chegou: chamo de novo já já`); break; }
        } else if (Date.now() - (mine.alone || 0) < 20 * 60000) { wait(5); later.push('morri 2 vezes buscando, e não há quem vá junto agora: tento sozinha daqui a pouco'); break; } else mine.alone = Date.now();
      }
      fit = true;
      me.limit += Date.now() - began - 15 * 60000;
      if (bot.entity.position.distanceTo(here) > 12) continue;  // she moved while getting ready: look again which is nearest
    }
    me.left = true;
    me.progress = `indo à lápide em ${key(p)}, a ${Math.round(p.distanceTo(here))} blocos`;
    g.tries++;
    g.last = Date.now();
    g.next = Date.now() + 60000 * 3 ** Math.min(g.tries, 4);  // if she dies or gets stuck on the way
    save();
    try {
      if (!bestOf('sword') && bot.inventory.emptySlotCount() > 5) await ops.kit({ name: 'tools' }, me).catch(() => check(me));
      // Without blocks to step on, a cave leaves her on a ledge with no way down or up.
      const deep = p.y < here.y - 12;
      const outside = !inNether() && (!mine.homes.casa || Math.abs(here.y - mine.homes.casa.y) < 8);  // never half way down
      if (outside && p.distanceTo(here) > 12 && count('dirt') + count('cobblestone') < 24) { await bring({ dirt: 32 }, me).catch(() => check(me)); if (count('dirt') + count('cobblestone') < 24) await ops.collect({ block: 'dirt', count: 32 }, me).catch(() => check(me)); }
      if (deep && outside && !(bestOf('chestplate') && bestOf('shield'))) await ops.gear({}, me).catch(() => check(me));  // down there with nothing on, the same thing kills her again
      const m = mine.pit;
      if (deep && outside && m && m.dimension === g.dimension && p.y < m.y - 6 && Math.hypot(m.x - here.x, m.z - here.z) < 160 && mineWay(p)[0].p.distanceTo(p) < 40) {  // by the mine: down its stairs, not by a new hole
        await travel(m.x, m.y, m.z, me);
        await alongMine(p, me);
      }
      if (deep && outside && p.distanceTo(bot.entity.position) > 10) {  // she fell there: not by the same way
        if (Math.hypot(p.x - here.x, p.z - here.z) > 24) await travel(p.x, null, p.z, me).catch(() => check(me));
        for (let i = 0; i < 40 && !bot.blockAt(p); i++) { check(me); await sleep(250); }  // just back from the dead, the ground is not there yet
        const shaft = shaftOver(p);
        if (process.env.DEBUG) send({ event: 'shaft', shaft: shaft && short(shaft), seen: bot.blockAt(p)?.name });
        if (shaft) await fetchWater(me).catch(() => check(me));
        if (shaft && count('water_bucket')) { me.progress = `descendo na água até ${key(p)}`; await waterDown(shaft, p, me).catch((e) => { check(me); later.push(`água: ${e.message}`); }); }
        else if (shaft || g.tries > 1) { me.progress = `cavando escada até ${key(p)}`; await stairsTo(p, me).catch((e) => { check(me); later.push(`escada: ${e.message}`); }); }
      }
      if (p.distanceTo(bot.entity.position) > 6) await ops.go_to({ x: p.x, y: p.y, z: p.z }, me).catch((e) => { check(me); if (p.distanceTo(bot.entity.position) > 10) throw e; });
      await sleep(600);
      const seen = bot.nearestEntity((e) => e.name === 'interaction' && e.position.distanceTo(p) <= 4);
      const r = seen ? await openGrave(me, p) : { opened: true, gone: true };
      if (r.opened) { mine.graves = mine.graves.filter((x) => x !== g); if (!r.gone) mine.fell = 0; save(); if (!r.gone) got.push(key(p)); } else later.push(`${key(p)}: não abriu`);
    } catch (e) {
      check(me);
      later.push(`${key(p)}: ${e.message}`);
      if (/vida baixa/.test(e.message)) await ops.home({ action: 'go', name: 'casa' }, me, true).catch(() => check(me));
      else if (/não saí do lugar|travei|no path|timeout|decide path/i.test(e.message) && mine.homes.casa) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
    } finally { sinking = ''; }
    if (bot.inventory.emptySlotCount() < 3) { for (const x of mine.graves) x.next = Math.max(x.next, Date.now() + 5 * 60000); later.push('inventário cheio: guarde as coisas (store), que eu volto a buscar as outras em 5 minutos'); break; }
  }
  // Several graves leave her full of spare tools: the worse ones go, so the ores fit.
  if (got.length && bot.inventory.emptySlotCount() < 4) {
    const best = new Set([...Object.keys(COST), 'shield'].map((k) => bestOf(k)?.slot));
    for (const i of bot.inventory.items().filter((x) => /^(wooden|stone)_(sword|pickaxe|axe|shovel|hoe)$/.test(x.name) && !best.has(x.slot))) { check(me); await bot.tossStack(i).catch(() => {}); }
    await sleep(300);
    for (const e of Object.values(bot.entities)) if (e.name === 'item' && e.position.distanceTo(bot.entity.position) < 6) e.tries = 3;  // left there on purpose
  }
  const ores = got.length ? await oresAround(me) : {};
  // From deep down she goes home by /home: the climb back is what kills her again, with everything on her.
  if (got.length && mine.homes.casa && !inNether() && (night() || bot.health < 14 || bot.entity.position.y < mine.homes.casa.y - 15)) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
  return { opened: got, ...(Object.keys(ores).length ? { ores_on_the_way: ores } : {}), ...(later.length ? { later } : {}), graves_left: mine.graves.length, inventory: ops.inventory().items };
}

// The nearest one it is time to try. After a failed try in the dark, the rest waits for the day; six failures and it is given up.
function dueGrave(here = bot.entity.position) {
  if (homebound()) return undefined;
  const dim = plain(bot.game.dimension);
  return mine.graves.filter((g) => g.dimension === dim && g.tries < 6 && (Math.hypot(g.x - here.x, g.y - here.y, g.z - here.z) < 30 ? Date.now() - (g.last || 0) > 60000  // right there: no waiting, day or night
    : g.next <= Date.now() && !(night() && (g.tries || g.y < here.y - 12 || Math.hypot(g.x - here.x, g.z - here.z) > 60))))
    .sort((a, b) => Math.hypot(a.x - here.x, a.z - here.z) - Math.hypot(b.x - here.x, b.z - here.z))[0];
}

setInterval(() => {
  if (!ready || !bot.health) return;
  carrying = bot.inventory.items().length;
  if (!mine.graves.length || bot.isSleeping || caring || (job && !job.done && /^(lápide|ajudar|dormir|lutar|script)$/.test(job.name)) || bot.health < 10 || foe() || !dueGrave()) return;
  if (bot.inventory.emptySlotCount() < 3) return;
  send({ event: 'auto', name: 'lápide' });
  run('lápide', fetchGraves, null, 12 * 60 * 1000, 'parei para buscar a lápide', true).then((r) => { if (!r.running) send({ event: 'job', name: 'lápide', result: r }); }, (e) => send({ event: 'job', name: 'lápide', result: { ok: false, error: e.message } }));
}, 2000);

// ---- a night with nothing on her chest is spent at home: most of her deaths began outside, in the dark ----
const OUTINGS = new Set(['activity', 'mine_trip', 'nether_trip', 'hunt', 'collect', 'harvest', 'build_plan', 'build_path', 'rail', 'rail_tunnel', 'clean_yard', 'water_well', 'stairs_down', 'trade', 'horse', 'mini_block', 'plant', 'build_farm']);
const homebound = () => night() && !!mine.homes.casa && plain(bot.game.dimension) === 'overworld' && bot.game.gameMode === 'survival' && !bestOf('chestplate')
  && !Object.values(bot.players).some((p) => p.entity && p.username !== bot.username && p.username !== PEER);  // with a player around she goes where they go
const fromHome = (x, z) => Math.hypot(x - mine.homes.casa.x, z - mine.homes.casa.z);
function stayIn(op, args) {
  if (!homebound() || askedFor(args.asked_by)) return;
  if (OUTINGS.has(op) || (op === 'go_to' && fromHome(+args.x, +args.z) > 20)) throw new Error('é noite e você está sem peitoral: fique em casa. Durma (sleep), arrume os baús ou faça armadura (gear), e saia de manhã');
}
setInterval(() => {
  if (!ready || !bot.health || bot.isSleeping || caring || dodging || foe() || !homebound() || (fromHome(bot.entity.position.x, bot.entity.position.z) < 24 && !below())) return;
  if (job && !job.done && /^(ajudar|dormir|lutar|script|home|teleporte|ir à mina|ir para casa)$/.test(job.name)) return;
  if (Date.now() < homeAt) return;
  homeAt = Date.now() + 60000;
  send({ event: 'auto', name: 'ir para casa' });
  run('ir para casa', async (me) => {
    await ops.home({ action: 'go', name: 'casa' }, me, true);
    await ops.sleep({}, me).catch(() => check(me));
    return { at: short(bot.entity.position), note: 'anoiteceu e você estava sem peitoral: vim para casa' };
  }, null, 12 * 60 * 1000, 'anoiteceu e você está sem peitoral: fui para casa', true).then((r) => { if (!r.running) send({ event: 'job', name: 'ir para casa', result: r }); }, (e) => send({ event: 'job', name: 'ir para casa', result: { ok: false, error: e.message } }));
}, 3000);
let homeAt = 0;

// ---- her farm and her mine: ready-made, like the house; and where each of her places begins and ends ----
const LINE = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };

// What of hers a block belongs to: '' for open ground.
function zoneOf(p, h = readHouse(p)) {
  const b = bot.blockAt(p);
  if (h && p.x >= h.x1 && p.x <= h.x2 && p.z >= h.z1 && p.z <= h.z2 && p.y >= h.floor && p.y <= h.roof + 4 && built(b)) return 'casa';
  if (inAnnex(p) && built(b)) return 'casa';
  const f = farmsHere().find((k) => inFarm(p, k));
  if (f && p.y >= f.y && p.y <= f.y + 2 && (/farmland|_fence|_gate$|torch$|_slab$/.test(b?.name || '') || Object.hasOwn(CROPS, b?.name || ''))) return 'horta';
  return '';
}

// A flat spot for `size`, off everything she already has.
function openGround(size, away) {
  const h = readHouse();
  const free = (s) => {
    const [cx, cz] = [s.x + size / 2, s.z + size / 2];
    if (nextDoor({ x: cx, z: cz }, 6 + size / 2)) return false;
    const far = (x1, x2, z1, z2) => Math.max(x1 - cx, cx - x2, z1 - cz, cz - z2) > size / 2 + away;
    return (!h || far(h.x1, h.x2, h.z1, h.z2)) && mine.houses.every((k) => far(k.x, k.x + k.size, k.z, k.z + k.size)) && farmsHere().every((k) => far(k.x - k.r, k.x + k.r, k.z - k.r, k.z + k.r));
  };
  for (const n of [40, 48]) { const s = ops.find_flat({ size, radius: n, many: true }).found.find(free); if (s) return s; }
  throw new Error(`nada plano de ${size}x${size} livre por perto: ande uns 60 blocos e tente de novo`);
}

// A full bucket, from the spring she knows (a place with "fonte" in its name) or the nearest still water.
async function fetchWater(me, but = []) {
  await bring({ water_bucket: 1 }, me);
  if (count('water_bucket')) return;
  await bring({ bucket: 1 }, me);
  if (!count('bucket')) await ops.craft({ item: 'bucket', count: 1 }, me).catch(() => check(me));
  if (!count('bucket')) return;
  const dim = plain(bot.game.dimension);
  const spring = mine.places.filter((m) => /fonte/i.test(m.name) && m.dimension === dim).sort((a, b) => away2(a) - away2(b))[0];
  if (spring && Math.hypot(spring.x - bot.entity.position.x, spring.z - bot.entity.position.z) > 24) await travel(spring.x, spring.y + 1, spring.z, me).catch(() => check(me));
  const still = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 72, count: 400 }).filter((p) => Number(bot.blockAt(p).getProperties().level || 0) === 0 && empty(bot.blockAt(p.offset(0, 1, 0))) && !wet(p.offset(0, 1, 0)) && footprint(p) !== 'horta');
  const near_ = (p) => (spring ? Math.hypot(p.x - spring.x, p.z - spring.z) : p.distanceTo(bot.entity.position));
  for (const p of still.filter((q) => !but.some((k) => k.equals(q))).sort((a, b) => near_(a) - near_(b)).slice(0, 4)) {
    try { await ops.water({ action: 'fill', x: p.x, y: p.y, z: p.z }, me); if (count('water_bucket')) return; } catch (e) { check(me); }
  }
}

// A spring that never runs dry: two by two, one deep, water in two opposite corners; the other two fill themselves, and so does what is taken.
async function growSpring({ x, z }, me) {
  if (plain(bot.game.dimension) !== 'overworld') throw new Error('só no overworld');
  let c;
  if (Number.isFinite(+x) && Number.isFinite(+z) && x !== undefined && z !== undefined) {
    if (Math.hypot(+x - bot.entity.position.x, +z - bot.entity.position.z) > 20) await travel(+x, null, +z, me);
    const g = groundAt(Math.floor(+x), Math.floor(+z), Math.floor(bot.entity.position.y) - 1);
    if (g === null) throw new Error('aí não tem chão natural livre: escolha outro ponto');
    c = new Vec3(Math.floor(+x), g, Math.floor(+z));
  } else { await goHome(me); const s = openGround(4, 3); c = new Vec3(s.x + 1, s.ground_y, s.z + 1); }
  const hole = [c, c.offset(1, 0, 1), c.offset(1, 0, 0), c.offset(0, 0, 1)];  // the two corners to be filled come first
  const rim = [-1, 0, 1, 2].flatMap((a) => [-1, 0, 1, 2].map((b) => c.offset(a, 0, b))).filter((p) => !hole.some((q) => q.equals(p)));
  if ([...hole, ...rim].some((p) => footprint(p, 1))) throw new Error('perto demais da casa, da horta ou do vizinho: escolha outro ponto');
  if ([...hole, ...rim].some((p) => { const b = bot.blockAt(p); return !solid(b) && !wet(p); })) throw new Error('o chão aí não é plano: precisa de 4x4');
  const lack = Math.max(0, 2 - count('water_bucket') - inChests('water_bucket', 64) - count('bucket') - inChests('bucket', 64));
  await bring({ water_bucket: 2 }, me);
  if (count('water_bucket') < 2) await bring({ bucket: 2 - count('water_bucket') }, me);
  for (let k = lack; k > 0 && await ops.craft({ item: 'bucket', count: 1 }, me).catch(() => { check(me); return null; }); k--);  // one will do, in two trips
  if (!count('bucket') && !count('water_bucket')) throw new Error('falta balde: 3 iron_ingot ou 3 copper_ingot');
  await bring({ cobblestone: rim.length }, me);
  const back = c.offset(-2, 1, 0);
  me.progress = 'cavando o poço';
  if (c.distanceTo(bot.entity.position) > 12) await travel(back.x, back.y, back.z, me);
  if (count('cobblestone') >= rim.length) for (const p of rim) { check(me); const b = bot.blockAt(p); if (b.name !== 'cobblestone') { const top = bot.blockAt(p.offset(0, 1, 0)); if (top && !top.name.endsWith('air')) await dig(top); await dig(b); await place('cobblestone', p); } }
  for (const p of hole) { check(me); const top = bot.blockAt(p.offset(0, 1, 0)); if (top && !top.name.endsWith('air')) await dig(top); if (solid(bot.blockAt(p))) await dig(bot.blockAt(p)); }
  const under = hole.map((p) => p.offset(0, -1, 0)).filter((p) => !solid(bot.blockAt(p)));
  for (const p of under) await place(count('cobblestone') ? 'cobblestone' : 'dirt', p);
  for (const p of hole.slice(0, 2)) {
    if (still(p, 'water')) continue;
    if (!count('water_bucket')) { me.progress = 'buscando água para o poço'; await fetchWater(me, hole); }  // not out of the hole itself
    if (!count('water_bucket')) throw new Error('buraco pronto, falta água: encha um balde num lago ou rio e chame de novo no mesmo ponto');
    await travel(back.x, back.y, back.z, me);
    await ops.water({ action: 'pour', ...short(p), flow: true }, me);
  }
  await sleep(1500);
  const full = hole.filter((p) => still(p, 'water')).length;
  if (full === 4) { mine.places = mine.places.filter((m) => !/^fonte/.test(m.name) || Math.hypot(m.x - c.x, m.z - c.z) > 48); ops.mark_place({ name: 'fonte infinita', ...short(c) }); }
  return { finished: full === 4, at: short(c), water: `${full}/4`, note: 'água sem fim: encha o balde aqui quantas vezes quiser, ela se refaz. Está no mapa como fonte infinita' };
}

// A click with a hoe, axe or shovel: with a shield on the other arm the game gives it to the shield, unless she crouches.
async function useTool(block) {
  bot.setControlState('sneak', true);
  await sleep(120);
  try { await bot.activateBlock(block, new Vec3(0, 1, 0)); await sleep(80); } finally { if (bot) bot.setControlState('sneak', false); }
}

const farmsHere = () => mine.farms.filter((f) => f.dimension === plain(bot.game.dimension));
const inFarm = (p, f, m = 0) => Math.abs(p.x - f.x) <= f.r + 1 + m && Math.abs(p.z - f.z) <= f.r + 1 + m;  // its fence included
const onField = (p) => farmsHere().find((f) => inFarm(p, f) && p.y > f.y && p.y < f.y + 5);
const NEARBY = 96;
const away2 = (k) => Math.hypot(k.x - bot.entity.position.x, k.z - bot.entity.position.z);
// The same work in each farm around, the nearest first; one that fails does not keep her from the others.
async function eachFarm(me, fn) {
  const main = mine.farm;
  const out = [];
  try {
    for (const left = farmsHere().filter((f) => away2(f) <= NEARBY); left.length;) {
      check(me);
      left.sort((a, b) => away2(a) - away2(b));
      const f = mine.farm = left.shift();
      if (away2(f) > 20) await travel(f.x + (f.way ? f.way[0] : f.r + 2), f.y + 1, f.z + (f.way ? f.way[1] : 0), me).catch(() => check(me));
      out.push(await fn(f).catch((e) => { check(me); return { problem: e.message }; }));
    }
  } finally { mine.farm = mine.farms.includes(main) ? main : mine.farms[0] || null; }
  return out;
}
const dropFarm = () => { mine.farms = mine.farms.filter((f) => f !== mine.farm); mine.farm = mine.farms[0] || null; save(); };
// The way into the farm: worked out, and opened if the fence closes it.
async function farmWay(me) {
  const f = mine.farm;
  const at = (x, y, z) => new Vec3(f.x + x, f.y + y, f.z + z);
  const ring = [];
  const R = f.r + 1;
  for (let x = -R; x <= R; x++) for (let z = -R; z <= R; z++) if (Math.max(Math.abs(x), Math.abs(z)) === R) ring.push([x, z]);
  const isFence = (b) => /_fence$|_gate$|_wall$/.test(b?.name || '');
  // The way in is a gap in the fence: the one that is there, on whichever side, or else the spot nearest to her house with free ground in front.
  // Never onto a wall, a bank or water: `n` clear cells straight out from it.
  const free = ([x, z], n = 1) => {
    if (Math.abs(x) === Math.abs(z)) return false;
    const [ox, oz] = [Math.abs(x) === R ? Math.sign(x) : 0, Math.abs(z) === R ? Math.sign(z) : 0];
    for (let k = 1; k <= n; k++) {
      const out = at(x + ox * k, 1, z + oz * k);
      if (![out, out.offset(0, 1, 0)].every((p) => empty(bot.blockAt(p)) && !/water|lava/.test(bot.blockAt(p)?.name || ''))) return false;
      if (![-1, -2].some((y) => solid(bot.blockAt(out.offset(0, y, 0))))) return false;
    }
    return true;
  };
  const gaps = ring.filter((c_) => free(c_) && empty(bot.blockAt(at(c_[0], 1, c_[1]))));
  const old = f.way && gaps.some(([x, z]) => x === f.way[0] && z === f.way[1]);
  if (!old) {
    const to = mine.home || mine.homes.casa || bot.entity.position;
    const by_ = ([x, z]) => Math.hypot(f.x + x - to.x, f.z + z - to.z);
    f.way = (gaps.length && gaps.length <= 3 ? gaps : [3, 2, 1].map((n) => ring.filter((c_) => free(c_, n))).find((l) => l.length) || []).sort((a, b) => by_(a) - by_(b))[0] || [R, 0];
    save();
  }
  if (isFence(bot.blockAt(at(f.way[0], 1, f.way[1])))) await dig(bot.blockAt(at(f.way[0], 1, f.way[1]))).catch((e) => { check(me); });
  return { ring, R, isFence, gateAt: (x, z) => x === f.way[0] && z === f.way[1] };
}
// Before she works in it: a farm fenced all around made her climb in on dirt. Old steps of dirt on the field go too.
async function openFarm(me) {
  const f = mine.farm;
  if (!f || f.dimension !== plain(bot.game.dimension) || Math.hypot(f.x - bot.entity.position.x, f.z - bot.entity.position.z) > 48) return;
  const R = f.r + 1;
  const side = [-R + 1, 0, R - 1].flatMap((k) => [[k, R], [k, -R], [R, k], [-R, k]]).filter(([x, z]) => /_fence$|_wall$/.test(bot.blockAt(new Vec3(f.x + x, f.y + 1, f.z + z))?.name || ''));
  if (side.length < 6) return;
  await farmWay(me);
  for (let x = -f.r; x <= f.r; x++) for (let z = -f.r; z <= f.r; z++) for (const y of [2, 1]) {
    const b = bot.blockAt(new Vec3(f.x + x, f.y + y, f.z + z));
    if (/^(dirt|grass_block|cobblestone)$/.test(b?.name || '')) await dig(b).catch(() => check(me));
  }
}

// The water of a farm: open, or in a slab laid in it, which waters the same and nobody falls in.
const lidded = (b) => /_slab$/.test(b?.name || '') && String(b.getProperties().waterlogged) === 'true';
async function lidWater(p, me) {
  if (bot.blockAt(p)?.name !== 'water') return;
  const have = () => bot.inventory.items().map((i) => i.name).find((n) => /_slab$/.test(n));
  if (!have()) {
    const kept = myChests(64).flatMap((c) => Object.keys(c.known?.items || {})).find((n) => /_slab$/.test(n));
    if (kept) await bring({ [kept]: 1 }, me); else { const w = planks(); if (w && count(w) >= 3) await ops.craft({ item: w.replace('_planks', '_slab'), count: 1 }, me).catch(() => check(me)); }
  }
  if (have()) await place(have(), p).catch(() => check(me));
}
async function growFarm(args, me) {
  // A place given: the farm that is there, or a new one. None given: the one she left unfinished.
  const at_ = [args.x, args.z].every((v) => v !== undefined && v !== null && Number.isFinite(+v)) && { x: +args.x, z: +args.z };
  const there = at_ && farmsHere().find((f) => inFarm(at_, f, 2));
  if (there) mine.farm = there;
  if (!there && (!mine.farm || args.new || (at_ && mine.farm.done !== false))) {
    if (mine.farms.length >= FARMS) throw new Error(`você já tem ${FARMS} hortas, o máximo: cuide delas`);
    const r = clamp(args.size, 5, 9, 7) >> 1;
    let c = { x: Math.floor(+args.x), y: Math.floor(+args.y), z: Math.floor(+args.z) };
    if (![c.x, c.y, c.z].every(Number.isFinite)) { const s = openGround(2 * r + 3, 2); c = { x: s.x + r + 1, y: s.ground_y, z: s.z + r + 1 }; }
    mine.farm = { ...c, r, dimension: plain(bot.game.dimension), done: false };
    mine.farms.push(mine.farm);
    save();
  }
  const f = mine.farm;
  if (nextDoor(f, f.r + 2)) { dropFarm(); throw new Error('esse terreno é do outro jogador: chame sem posição, que eu acho outro'); }
  const by = readHouse(new Vec3(f.x, f.y, f.z));
  if (by && f.x + f.r + 2 >= by.x1 && f.x - f.r - 2 <= by.x2 && f.z + f.r + 2 >= by.z1 && f.z - f.r - 2 <= by.z2) { dropFarm(); throw new Error('colado na casa: a horta com a cerca precisa ficar a 2 blocos das paredes. Chame sem posição, que eu acho o lugar'); }
  const c = new Vec3(f.x, f.y, f.z);
  await travel(f.x + (f.way ? f.way[0] : f.r + 1), f.y + 1, f.z + (f.way ? f.way[1] : 0), me);
  const problems = [];
  const lacking = {};
  const at = (x, y, z) => new Vec3(f.x + x, f.y + y, f.z + z);
  const cellsIn = [];
  for (let x = -f.r; x <= f.r; x++) for (let z = -f.r; z <= f.r; z++) cellsIn.push([x, z]);
  await bring({ water_bucket: 1, dirt: 16, torch: 4 }, me);
  for (const s_ of ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']) if (!args.seed || plain(args.seed) === s_) await bring({ [s_]: inChests(s_, 64) + count(s_) }, me);
  me.progress = 'nivelando';
  for (const [x, z] of cellsIn) {
    check(me);
    const g = bot.blockAt(at(x, 0, z));
    const up = bot.blockAt(at(x, 1, z));
    try {
      for (const k of [3, 2]) { const b = bot.blockAt(at(x, k, z)); if (/^(dirt|cobblestone)$/.test(b?.name || '')) await dig(b); }  // steps she left over the field
      if (solid(up) && mayDig(up)) await dig(up);
      if (/^(water|farmland|dirt|grass_block)$/.test(g.name) || lidded(g)) continue;
      if (solid(g) && mayDig(g)) await dig(g);
      if (count('dirt')) await place('dirt', at(x, 0, z)); else lacking.dirt = (lacking.dirt || 0) + 1;
    } catch (e) { check(me); problems.push(e.message); }
  }
  me.progress = 'água';
  const still = (p) => { const b = bot.blockAt(p); return b?.name === 'water' && Number(b.getProperties().level) === 0; };
  // Water on top of the field washes the crops away: back into the bucket.
  for (const [x, z] of cellsIn) if (still(at(x, 1, z))) {
    await bring({ bucket: 1 }, me);
    if (count('bucket')) await ops.water({ action: 'fill', ...short(at(x, 1, z)) }, me).then(() => sleep(4000)).catch((e) => { check(me); problems.push(`água por cima da horta: ${e.message}`); }); else lacking.bucket = 1;
  }
  if (!cellsIn.some(([x, z]) => still(at(x, 0, z)) || lidded(bot.blockAt(at(x, 0, z))))) {
    if (!count('water_bucket')) await fetchWater(me);
    if (!count('water_bucket')) lacking[count('bucket') ? 'agua_perto (fonte)' : 'bucket'] = 1;
    else try { if (solid(bot.blockAt(c))) await dig(bot.blockAt(c)); await ops.water({ action: 'pour', x: c.x, y: c.y, z: c.z }, me); } catch (e) { check(me); problems.push(`água: ${e.message}`); }
  }
  if (still(c)) await lidWater(c, me);
  me.progress = 'plantando';
  const seed = plain(args.seed) || ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds'].sort((a, b) => count(b) - count(a))[0];
  const bare = cellsIn.filter(([x, z]) => /^(dirt|grass_block|farmland)$/.test(bot.blockAt(at(x, 0, z))?.name || '') && empty(bot.blockAt(at(x, 1, z)))).map(([x, z]) => at(x, 0, z));
  let planted = 0;
  if (bare.length) {
    if (!bot.inventory.items().some((i) => /_hoe$/.test(i.name))) await ops.gear({ tools: ['hoe'] }, me).catch(() => check(me));
    if (!count(seed)) lacking[seed] = bare.length;
    else { const r = await ops.plant({ seed, boxes: bare.slice(0, 128).map((p) => ({ x1: p.x, y1: p.y, z1: p.z })) }, me).catch((e) => { check(me); return { planted: 0, problem: e.message }; }); planted = r.planted; if (r.problem) problems.push(r.problem); }
  }
  me.progress = 'cerca';
  const { ring, R, isFence, gateAt } = await farmWay(me);
  let open = ring.filter(([x, z]) => !gateAt(x, z) && !isFence(bot.blockAt(at(x, 1, z))));
  if (open.length) {
    await walk(new goals.GoalNear(f.x + Math.round(f.way[0] * (R + 3) / R), f.y + 1, f.z + Math.round(f.way[1] * (R + 3) / R), 1), 15000).catch(() => check(me));  // off the field: the table needs a spot, and crops get trampled
    // The wood of the fence that is already there; otherwise the one she has most of, in her chests too.
    const there = ring.map(([x, z]) => bot.blockAt(at(x, 1, z))?.name || '').find((n) => /_fence$/.test(n));
    const have = (n) => count(n) + inChests(n, 64);
    const woods = ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak', 'cherry', 'pale_oak', 'mangrove'];
    const worth = (w) => have(`${w}_fence`) + (have(`${w}_planks`) + 4 * have(`${w}_log`)) * 0.6;
    const wood = there ? there.replace('_fence', '') : woods.sort((a, b) => worth(b) - worth(a))[0];
    await bring({ [`${wood}_fence`]: open.length }, me);
    const boards = Math.ceil(Math.max(0, open.length - count(`${wood}_fence`)) / 3) * 5 + 6;
    if (count(`${wood}_fence`) < open.length) await stock({ [`${wood}_planks`]: boards }, me);
    const fence = `${wood}_fence`;
    const want = open.length - count(fence);
    if (want > 0 && count(`${wood}_planks`) >= 4) {
      const n = Math.min(want, 3 * Math.floor(count(`${wood}_planks`) / 5));
      if (count('stick') < Math.ceil(n / 3) * 2) await ops.craft({ item: 'stick', count: Math.ceil(n / 3) * 2 }, me).catch(() => check(me));
      if (n > 0) await ops.craft({ item: fence, count: n }, me).catch((e) => { check(me); problems.push(e.message); });
    }
    for (let pass = 0; pass < 2; pass++) for (const [x, z] of open.sort((a, b) => Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0]))) {
      if (!count(fence)) break;
      const p = at(x, 1, z);
      if (isFence(bot.blockAt(p))) continue;
      if (pass) await walk(new goals.GoalNear(f.x + x + Math.sign(x) * (Math.abs(x) === R ? 2 : 0), f.y + 1, f.z + z + Math.sign(z) * (Math.abs(z) === R ? 2 : 0), 1), 20000).catch(() => check(me));  // a far corner shows only from outside
      try { const b = bot.blockAt(p); if (!empty(b)) { if (!mayDig(b)) continue; await dig(b); } if (!solid(bot.blockAt(p.offset(0, -1, 0))) && count('dirt')) await place('dirt', p.offset(0, -1, 0)); await place(fence, p); } catch (e) { check(me); problems.push(e.message); }
    }
    open = ring.filter(([x, z]) => !gateAt(x, z) && !isFence(bot.blockAt(at(x, 1, z))));
    if (open.length) lacking[fence] = open.length;
  }
  for (const [x, z] of [[-R, -R], [R, -R], [-R, R], [R, R]]) if (count('torch') && isFence(bot.blockAt(at(x, 1, z))) && empty(bot.blockAt(at(x, 2, z)))) await place('torch', at(x, 2, z), 'down').catch(() => check(me));
  await pickUp(8, me);
  if (!Object.keys(lacking).length) { f.done = true; mine.farm = mine.farms[0]; save(); }
  return { farm: { center: c, x1: f.x - f.r, x2: f.x + f.r, z1: f.z - f.r, z2: f.z + f.r, ground_y: f.y, entrance: `vão na cerca em ${f.x + f.way[0]},${f.z + f.way[1]}` }, planted, ...(Object.keys(lacking).length ? { finished: false, still_need: lacking, note: 'junte isso e chame build_farm de novo: ela completa' } : { finished: true, note: 'agora é só harvest quando crescer' }), ...(problems.length ? { problems: [...new Set(problems)].slice(0, 4) } : {}) };
}

// What is ripe around her, picked and sown again.
async function reap(me) {
  await openFarm(me);
  const ripe = bot.findBlocks({ matching: Object.keys(CROPS).map((n) => bot.registry.blocksByName[n].id), maxDistance: 32, count: 128 })
    .filter((p) => { const b = bot.blockAt(p); return Number(b.getProperties().age) >= CROPS[b.name][1] && !nextDoor(p); });
  let got = 0;
  for (const p of ripe) {
    check(me);
    const [seed] = CROPS[bot.blockAt(p).name] || [];
    try {
      await dig(bot.blockAt(p));
      got++;
      if (seed && !count(seed)) { await sleep(300); await pickUp(3, me); }
      if (seed && count(seed)) { await near(p); await bot.equip(itemNamed(seed), 'hand'); placing = true; try { await bot.placeBlock(bot.blockAt(p.offset(0, -1, 0)), new Vec3(0, 1, 0)); } finally { placing = false; } }
    } catch (e) { check(me); }
  }
  const growing = bot.findBlocks({ matching: Object.keys(CROPS).map((n) => bot.registry.blocksByName[n].id), maxDistance: 32, count: 128 }).length;
  if (got) await pickUp(12, me);
  const replanted = await mendFarm(me);
  return { harvested: got, ...(replanted ? { replanted } : {}), ...(bareCells().length ? { bare_spots: `${bareCells().length} sem planta: falta semente ou enxada (build_farm completa)` } : {}), still_growing: growing, note: got ? 'replantei o que deu' : growing ? 'nada maduro ainda: leva uns 20 a 40 min, faça outra coisa' : 'não tem plantação por perto: build_farm' };
}

// The cells of her farm with nothing growing: trampled, eaten or never planted.
function bareCells(f = mine.farm) {
  if (!f || f.dimension !== plain(bot.game.dimension)) return [];
  const out = [];
  for (let x = f.x - f.r; x <= f.x + f.r; x++) for (let z = f.z - f.r; z <= f.z + f.r; z++) {
    const p = new Vec3(x, f.y, z);
    if (/^(dirt|grass_block|farmland)$/.test(bot.blockAt(p)?.name || '') && empty(bot.blockAt(p.offset(0, 1, 0)))) out.push(p);
  }
  return out;
}

// Tills and plants them again, with whatever seed she has most of.
async function mendFarm(me) {
  const bare = bareCells();
  if (!bare.length || mine.farm.x === undefined || Math.hypot(mine.farm.x - bot.entity.position.x, mine.farm.z - bot.entity.position.z) > 40) return 0;
  if (!Object.values(CROPS).some(([n]) => count(n))) for (const [n] of Object.values(CROPS)) await bring({ [n]: Math.min(inChests(n, 64), bare.length) }, me).catch(() => check(me));
  const seed = Object.values(CROPS).map(([n]) => n).sort((a, b) => count(b) - count(a))[0];
  if (!count(seed)) return 0;
  if (!bestOf('hoe')) await ops.gear({ tools: ['hoe'] }, me).catch(() => check(me));
  const r = await ops.plant({ seed, boxes: bare.slice(0, Math.min(count(seed), 128)).map((p) => ({ x1: p.x, y1: p.y, z1: p.z })) }, me).catch(() => { check(me); return {}; });
  return r.planted || 0;
}

// Down to the galleries, one after another, for at most three days of the game in a row; then home and into the chest.
// Everything dug is written down in mine.pit.path.
// One way in, for good: what is blocked down there is gone round from inside, never by another hole up here.
const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' };
const RIGHT = { north: 'east', east: 'south', south: 'west', west: 'north' };
// Falls a fit player walks away from, for the time of fn: the way down through a cave.
async function bigDrops(fn) {
  const s = steps_;
  const was = s.maxDropDown;
  s.maxDropDown = Math.max(was, Math.min(10, Math.floor(bot.health) - 6));
  try { return await fn(); } finally { s.maxDropDown = was; }
}
// On the roof of a cave no step holds: opens it one block ahead, never under her feet, and drops to a floor she sees is safe.
async function dropIn(ways, me) {
  const at = bot.entity.position.floored();
  const name = (p) => bot.blockAt(p)?.name || 'lava';
  for (const w of ways) {
    const to = at.plus(SIDES[w]);
    let k = 1;
    while (k < 4 && solid(bot.blockAt(to.offset(0, -k, 0)))) k++;
    let land = k;
    while (land < k + 10 && /air$/.test(name(to.offset(0, -land, 0)))) land++;
    const floor = to.offset(0, 1 - land, 0);
    if (land - k < 2 || at.y - floor.y > Math.min(10, Math.floor(bot.health) - 6) || !solid(bot.blockAt(to.offset(0, -land, 0)))) continue;
    const cut = Array.from({ length: k + 1 }, (_, i) => to.offset(0, 1 - i, 0));
    if ([...cut, floor].some((p) => FACES.some((f) => /^(lava|water|magma_block)$/.test(name(p.plus(f)))))) continue;
    if (cut.some((p) => solid(bot.blockAt(p)) && !mayDig(bot.blockAt(p)))) continue;
    for (const p of cut) if (solid(bot.blockAt(p))) await dig(bot.blockAt(p)).catch(() => check(me));
    await bigDrops(() => walk(new goals.GoalBlock(floor.x, floor.y, floor.z), 12000)).catch(() => check(me));
    if (at.y - Math.floor(bot.entity.position.y) >= 2) return true;
  }
  return false;
}
async function descend(way, goal, me, dug = () => {}) {
  const y = () => Math.floor(bot.entity.position.y);
  for (let i = 0; i < 24 && y() > goal + 1 && !enough(); i++) {
    check(me);
    let went = false;
    for (const w of [way, LEFT[way], RIGHT[way]]) {  // never back under its own steps
      const from = bot.entity.position.floored();
      const r = await ops.stairs_down({ to_y: goal, toward: w }, me);
      dug(r, from, 'escada');
      if (from.y - y() >= 2) { way = w; went = true; break; }
    }
    if (went) continue;
    // Into the cave that is in the way, and down by it: steps of its own, drops she can take, blocks put where they lack.
    const top = bot.entity.position.floored();
    me.progress = `descendo pela caverna, y=${top.y}`;
    if (await dropIn([way, LEFT[way], RIGHT[way]], me)) { dug({}, top, 'caverna'); continue; }
    await walk(new goals.GoalY(Math.max(goal, top.y - 8)), 25000).catch(() => check(me));
    if (top.y - y() >= 2) { dug({}, top, 'caverna'); continue; }
    for (const w of [way, LEFT[way], RIGHT[way]]) {
      const from = bot.entity.position.floored();
      const r = await ops.tunnel({ length: 6, direction: w }, me);
      dug(r, from, 'desvio');
      if (r.dug >= 3) { way = w; went = true; break; }
    }
    if (!went) break;
  }
  return way;
}
async function intoMine(me) {
  const m = mine.pit;
  if (!m?.bottom || m.dimension !== plain(bot.game.dimension) || Math.hypot(m.x - bot.entity.position.x, m.z - bot.entity.position.z) > 160) return false;
  if (bot.entity.position.y > m.y - 5) {
    await travel(m.x, m.y, m.z, me);
    if (!(await alongMine(m.bottom, me).catch(() => check(me)))) await bigDrops(() => walk(new goals.GoalNear(m.bottom.x, m.bottom.y, m.bottom.z, 1), 90000)).catch(() => check(me));
  }
  return bot.entity.position.y < m.y - 4;
}
// A hole she was about to make up here, when it is her own idea and not a step of something else.
function noNewHole(script) {
  if (script && script.name !== 'script') return;
  const at = bot.entity.position.floored();
  const top = surface(at.x, at.z, at.y + 40, 70);
  if (inNether() || (top !== null && at.y < top - 5)) return;
  const m = mine.pit;
  throw new Error(m ? `nada de buraco novo: a sua mina tem uma entrada só, em ${m.x},${m.y},${m.z}. Use mine_trip, que desce por ela` : 'nada de buraco avulso: use mine_trip, que faz a sua mina, com uma entrada só');
}

// The oldest dead-end galleries leave the map when it gets long, never the stairs and corridors: without them there is no way in or out.
function lessMap(path, most = 200) {
  const v = (s) => new Vec3(...s.split(',').map(Number));
  let over = path.length - most;
  return path.filter((l, i) => {
    if (over <= 0 || l.what !== 'galeria' || path.some((o, k) => k > i && o.what !== 'galeria' && v(o.from).distanceTo(v(l.to)) < 3)) return true;
    over--;
    return false;
  });
}
// Where to go on from once a bottom has no side left: the end of the gallery nearest to the entrance, straight ahead. Never where she happens to stand, that may be home.
function nextBase(m, goal) {
  const v = (s) => new Vec3(...s.split(',').map(Number));
  m.bases = m.bases || [];
  const ends = m.path.filter((l) => l.what === 'galeria').map((l) => ({ a: v(l.from), b: v(l.to), id: l.to }))
    .filter((l) => l.b.y <= goal + 6 && Math.max(Math.abs(l.b.x - l.a.x), Math.abs(l.b.z - l.a.z)) >= 15 && !m.bases.some((k) => v(k).distanceTo(l.b) < 12))
    .sort((p, q) => Math.hypot(p.b.x - m.x, p.b.z - m.z) - Math.hypot(q.b.x - m.x, q.b.z - m.z));
  if (!ends.length) return false;
  const [dx, dz] = [ends[0].b.x - ends[0].a.x, ends[0].b.z - ends[0].a.z];
  m.bases = [...m.bases, ends[0].id].slice(-40);
  m.bottom = short(ends[0].b);
  m.way = Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : dz > 0 ? 'south' : 'north';
  m.n = 0;
  m.turns = 0;
  save();
  return true;
}
// The mines she knows: one in use (mine.pit), the others kept aside with their own maps. A new one only when a player asks.
function newPit() {
  const s = openGround(5, 10);
  const e = new Vec3(s.x + 2, s.ground_y + 1, s.z + 2);
  const h = readHouse(e);
  const [dx, dz] = h ? [e.x - (h.x1 + h.x2) / 2, e.z - (h.z1 + h.z2) / 2] : [1, 0];
  return { ...short(e), way: Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : dz > 0 ? 'south' : 'north', bottom: null, n: 0, path: [], dimension: plain(bot.game.dimension) };
}
const mineName = () => mine.pit?.name || 'principal';
const minesKnown = () => [...(mine.pit ? [mine.pit] : []), ...(mine.mines || [])].map((m) => ({ name: m.name || 'principal', entrance: `${m.x},${m.y},${m.z}`, ...(m === mine.pit ? { in_use: true } : {}) }));
function useMine(name) {
  if (!name || plain(name) === plain(mineName())) return false;
  const k = (mine.mines || []).findIndex((m) => plain(m.name || 'principal') === plain(name));
  if (k < 0) throw new Error(`não conheço a mina ${name}: ${minesKnown().map((m) => m.name).join(', ') || 'ainda não há nenhuma'}`);
  if (below()) throw new Error('você está dentro de outra mina: saia com climb_out primeiro');
  const [m] = mine.mines.splice(k, 1);
  if (mine.pit) mine.mines.push(mine.pit);
  mine.pit = m;
  save();
  return true;
}
async function openMine({ name, x, z, asked_by }, me) {
  if (!askedFor(asked_by)) throw new Error('mina nova só quando um jogador pede: asked_by com o nome dele, que precisa estar online');
  if (!name || minesKnown().some((m) => plain(m.name) === plain(name))) throw new Error('name: um nome novo para esta mina');
  if (minesKnown().length >= 4) throw new Error('já são 4 minas, que é o máximo');
  if (below()) throw new Error('você está dentro de uma mina: saia com climb_out primeiro');
  if (inNether()) throw new Error('mina é no mundo normal');
  if (Number.isFinite(+x) && Number.isFinite(+z) && x !== undefined && z !== undefined) await travel(Math.floor(+x), null, Math.floor(+z), me);
  const pit = { ...newPit(), name: String(name).slice(0, 30) };
  const near = [mine.pit, ...(mine.mines || [])].find((m) => m && m.dimension === pit.dimension && Math.hypot(m.x - pit.x, m.z - pit.z) < 60);
  if (near) throw new Error(`a mina ${near.name || 'principal'} já tem a entrada a ${Math.round(Math.hypot(near.x - pit.x, near.z - pit.z))} blocos daqui: outra só a 60 ou mais, mande x e z`);
  if (mine.pit) mine.mines = [...(mine.mines || []), mine.pit];
  mine.pit = pit;
  save();
}
// What a trip can be for: she goes down only for an ore she lacks, and comes back when she has it.
const ORES = { iron: /^(raw_iron|iron_ingot)$/, copper: /^(raw_copper|copper_ingot)$/, gold: /^(raw_gold|gold_ingot)$/, coal: /^(coal|charcoal)$/, diamond: /^diamond$/, redstone: /^redstone$/, lapis: /^lapis_lazuli$/, emerald: /^emerald$/, stone: /^(stone|cobblestone|cobbled_deepslate)$/ };
async function mineTrip(args, me) {
  const ore = plain(args.ore).replace(/^(raw|deepslate)_/, '').replace(/_(ore|ingot|lazuli)$/, '').replace(/^cobblestone$/, 'stone');
  const want = Math.floor(clamp(args.count, 1, 256, 0));
  if (!ORES[ore] || !want) throw new Error(`só se desce à mina quando falta minério: mande ore (${Object.keys(ORES).join(', ')}) e count, quanto você precisa ter ao todo`);
  const have = () => inStock(ORES[ore]);
  if (have() >= want) throw new Error(`não precisa ir à mina: você já tem ${have()} de ${ore}, contando os baús`);
  const enoughNow = () => enough() || (have() >= want ? `já tenho ${have()} de ${ore}` : null);
  if (args.new) await openMine(args, me);
  else useMine(args.name);
  if (!bestOf('pickaxe') || lasts(bestOf('pickaxe')) < 40) await ops.gear({ tools: ['pickaxe'] }, me);
  if (count('torch') < 16) await ops.craft({ item: 'torch', count: 16 }, me).catch(() => check(me));
  await bring({ cobblestone: 8, stick: 4 }, me);
  const deep = tierOf(bestOf('pickaxe') || { name: '' }) >= TIERS.indexOf('iron');
  const goal = Math.floor(clamp(args.y, -58, 60, deep ? -54 : 16));
  const days = Math.floor(clamp(args.days, 0, 3, 0));  // 0: a single gallery
  if (!mine.pit) {
    mine.pit = newPit();
    save();
  }
  const m = mine.pit;
  m.path = (m.path || []).filter((l) => l.from !== l.to);
  if (m.bottom && (m.bottom.y > m.y - 10 || inAnnex(m.bottom)) && m.path.some((l) => Number(l.to.split(',')[1]) < m.y - 20) && !nextBase(m, goal)) m.bottom = null;  // not a bottom at all
  if (m.since === undefined || m.since === null) { m.since = bot.time.day; save(); }
  let [wx, wz] = LINE[m.way];
  const ores = {};
  const stops = [];
  const at = () => bot.entity.position.floored();
  const dug = (r, from, what) => {
    for (const [k, n] of Object.entries(r.ores || {})) ores[k] = (ores[k] || 0) + n;
    if (key(from) !== key(at())) m.path = lessMap([...m.path, { what, from: key(from), to: key(at()), day: bot.time.day, ...(r.ores && Object.keys(r.ores).length ? { ores: r.ores } : {}) }]);
    save();
  };
  const goTo = async (p) => { if (at().y < m.y + 1 && p.y < m.y - 3 && at().distanceTo(p) > 20) await alongMine(p, me).catch(async (e) => { check(me); await ops.home({ action: 'go', name: 'casa' }, me, true); throw e; }); if (at().y < m.y + 1 && at().distanceTo(p) > 6 && await onFoot(p, 0, 30000, me)) return true; await walk(new goals.GoalNear(p.x, p.y, p.z, 0), 45000).catch(() => check(me)); return at().distanceTo(p) < 1.6; };
  me.progress = 'indo para a mina';
  const mouth = new Vec3(m.x, m.y, m.z);
  if (at().y > m.y - 4) {
    await travel(m.x, m.y, m.z, me);
    if (!(await goTo(mouth))) throw new Error('não consegui chegar à entrada da mina');
    // The way in, so it looks like a mine and not like a hole: two posts and a beam.
    const post = !m.path.length && bot.inventory.items().map((i) => i.name).find((n) => /_(log|planks)$/.test(n) && count(n) >= 9);
    if (post) for (const y of [0, 1, 2]) for (const s of y === 2 ? [1, -1, 0] : [1, -1]) await place(post, new Vec3(m.x + wz * s, m.y + y, m.z + wx * s)).catch(() => check(me));
    await goTo(mouth);
  }
  delete m.closed; delete m.stuck;
  if (m.bottom && !(await goTo(new Vec3(m.bottom.x, m.bottom.y, m.bottom.z)))) {  // the way down is broken: on from as far as it goes
    m.bottom = at().y < m.y - 3 && !whereIn(at()) ? short(at()) : null;  // sent home on the way, she may stand in her cellar
    m.n = 0;
    if (!m.bottom) { m.way = LEFT[m.way]; await goTo(mouth); }
    stops.push('o caminho estava interrompido: segui por outro lado, pela mesma entrada');
  }
  if (!m.bottom || m.bottom.y > goal + 1) {
    const from = m.bottom || short(mouth);
    const way = await descend(m.way, goal, me, dug);
    if (!m.bottom || from.y - at().y >= 3) { m.bottom = short(at()); m.n = 0; m.way = way; save(); } else await goTo(new Vec3(m.bottom.x, m.bottom.y, m.bottom.z));
    if (m.bottom.y > goal + 1) stops.push(`parei em y ${m.bottom.y}`);
  }
  const b = m.bottom;
  [wx, wz] = LINE[m.way];
  // A corridor that ends (a cave, water): the next one from the same bottom to another side, and after all of them from where the last one ended.
  const turn = () => { m.turns = (m.turns || 0) + 1; if (m.turns % 4 === 0 && nextBase(m, goal)) return; m.way = LEFT[m.way]; m.n = 0; save(); };
  let turned = 0;
  while (!enoughNow() && b && b.y <= m.y - 5) {
    check(me);
    // A corridor onwards, 4 blocks at a time, and from each stop a gallery to either side.
    const step = Math.floor(m.n / 2) + 1;
    const hall = new Vec3(b.x + wx * 4 * step, b.y, b.z + wz * 4 * step);
    me.progress = `mina: galeria ${m.n + 1}`;
    if (m.n % 2 === 0) {
      const from = hall.offset(-wx * 4, 0, -wz * 4);
      if (!(await goTo(from))) { stops.push('não voltei ao corredor'); turn(); break; }
      const r = await ops.tunnel({ length: 4, direction: m.way }, me);
      dug(r, from, 'corredor');
      if (at().distanceTo(hall) > 1.5) { stops.push(`corredor: ${r.stopped || 'não terminou'}`); if (enoughNow()) break; turn(); if (++turned > 4 || m.bottom.x !== b.x || m.bottom.z !== b.z) break; [wx, wz] = LINE[m.way]; continue; }
    } else if (!(await goTo(hall))) { stops.push('não voltei ao corredor'); turn(); break; }
    const [sx, sz] = m.n % 2 ? [-wz, -wx] : [wz, wx];
    const r = await ops.tunnel({ length: 24, direction: Object.keys(LINE).find((k) => LINE[k][0] === sx && LINE[k][1] === sz) }, me);
    dug(r, hall, 'galeria');
    if (r.stopped) stops.push(`galeria: ${r.stopped}`);
    if (enoughNow()) break;
    m.n++;
    save();
    if (!days || bot.time.day - m.since >= days || onHer() < 3) break;
  }
  const spent = bot.time.day - m.since;
  m.since = null;
  save();
  if (bot.health > 8) await outOfMine(me);
  me.progress = 'voltando para casa';
  let h = below() ? null : readHouse();
  if (!h && mine.homes.casa) { await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me)); h = readHouse(); }
  if (h && h.door.distanceTo(bot.entity.position) > 8) await travel(h.door.x, h.door.y, h.door.z, me).catch(() => check(me));
  const put = await ops.store({}, me).catch((e) => { check(me); return { error: e.message }; });
  return { ores, [`${ore}_now`]: have(), wanted: want, galleries: m.n, bottom: m.bottom, days: spent, ...(stops.length ? { stopped: [...new Set(stops)].slice(-4) } : {}), stored: put.stored || put.error || put.note, gear: gearNow() };
}

// ---- her day: what has to be done every day of the game, by itself and without the model ----
const inStock = (re) => bot.inventory.items().filter((i) => re.test(i.name)).reduce((n, i) => n + i.count, 0) + myChests(200).flatMap((c) => Object.entries(c.known?.items || {})).filter(([n]) => re.test(n)).reduce((n, [, k]) => n + k, 0);

async function goHome(me) {
  const h = readHouse();
  if (h && h.door.distanceTo(bot.entity.position) < 40) return h;
  const c = mine.homes.casa;
  if (c && Math.hypot(c.x - bot.entity.position.x, c.z - bot.entity.position.z) > 60) await ops.home({ action: 'go', name: 'casa' }, me).catch(() => check(me));
  await sleep(1000);
  return readHouse();
}

// ---- the path: three wide, from her door to the way into her farm, of trodden earth with cobble and gravel in it, slabs where it climbs and lamps beside it ----
const TRODDEN = /^(dirt_path|cobblestone|gravel)$/;
function groundAt(x, z, y0) {
  for (let y = y0 + 16; y > y0 - 16; y--) {
    const p = new Vec3(x, y, z);
    const b = bot.blockAt(p);
    if (!b || wet(p) || b.name === 'lava') return null;
    if (b.boundingBox !== 'block' || /_leaves$|_slab$/.test(b.name)) continue;
    return y < y0 + 16 && (NATURAL.has(b.name) || TRODDEN.test(b.name)) ? y : null;
  }
  return null;
}
async function routePath(from, to, h, me) {
  const seen = new Map();
  const ground = (x, z, y) => { const k = `${x},${z}`; if (!seen.has(k)) { const g = groundAt(x, z, y); const p = g !== null && new Vec3(x, g + 1, z); const zone = p && footprint(p, 1, h); seen.set(k, g === null || (zone && !(zone === 'horta' && !footprint(p, 0, h))) ? null : g); } return seen.get(k); };
  const best = new Map([[`${from.x},${from.z}`, 0]]);
  const open = [{ x: from.x, y: from.y, z: from.z, g: 0, f: 0, dir: -1, back: null }];
  for (let n = 0; open.length && n < 9000; n++) {
    if (n % 150 === 0) { check(me); await sleep(5); }
    let k = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[k].f) k = i;
    const [c] = open.splice(k, 1);
    if (c.x === to.x && c.z === to.z) { const out = []; for (let q = c; q; q = q.back) out.unshift({ x: q.x, y: q.y, z: q.z }); return out; }
    SIDEWAYS.forEach((d, dir) => {
      const [x, z] = [c.x + d.x, c.z + d.z];
      const y = ground(x, z, c.y);
      if (y === null || Math.abs(y - c.y) > 3) return;
      const tight = SIDEWAYS.some((e) => ground(x + e.x, z + e.z, y) === null) && Math.hypot(x - to.x, z - to.z) > 2 ? 1.5 : 0;
      const g = c.g + 1 + [0, 1.5, 6, 14][Math.abs(y - c.y)] + (dir !== c.dir ? 0.4 : 0) + tight;
      if (g >= (best.get(`${x},${z}`) ?? Infinity)) return;
      best.set(`${x},${z}`, g);
      open.push({ x, y, z, g, f: g + Math.abs(x - to.x) + Math.abs(z - to.z), dir, back: c });
    });
  }
  return null;
}
async function drawPath(me) {
  const f = mine.farm;
  if (!f || !f.way) throw new Error('sem horta com entrada: antes build_farm');
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa');
  const R = f.r + 1;
  const line = [1, 2, 3, 4, 5].map((k) => ({ x: h.door.x + h.out[0] * k, y: h.door.y - 1, z: h.door.z + h.out[1] * k }));
  const to = { x: f.x + (Math.abs(f.way[0]) === R ? Math.sign(f.way[0]) * (R + 1) : f.way[0]), z: f.z + (Math.abs(f.way[1]) === R ? Math.sign(f.way[1]) * (R + 1) : f.way[1]) };
  const rest = await routePath(line[4], to, h, me);
  if (!rest) throw new Error('não achei por onde passar um caminho da porta até a horta');
  line.push(...rest.slice(1));
  // No step higher than one: the ground is cut down to it, or filled near the two ends.
  const n = line.length - 1;
  const [y0, y1] = [line[0].y, f.y];
  const ys = line.map((c) => c.y);
  for (let i = 1; i <= n; i++) ys[i] = Math.min(ys[i], ys[i - 1] + 1);
  for (let i = n - 1; i >= 0; i--) ys[i] = Math.min(ys[i], ys[i + 1] + 1);
  line.forEach((c, i) => { c.y = Math.max(ys[i], y0 - i, y1 - (n - i)); });
  const cells_ = new Map();
  line.forEach((c, i) => {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const k = `${c.x + dx},${c.z + dz}`;
      const far = Math.abs(dx) + Math.abs(dz);
      if (cells_.has(k) && cells_.get(k).far <= far) continue;
      const p = new Vec3(c.x + dx, c.y + 1, c.z + dz);
      const g = groundAt(p.x, p.z, c.y);
      if (far && (footprint(p, 0, h) || g === null || Math.abs(g - c.y) > 2)) continue;
      cells_.set(k, { x: p.x, y: c.y, z: p.z, far, i });
    }
  });
  const higher = (c) => SIDEWAYS.some((d) => cells_.get(`${c.x + d.x},${c.z + d.z}`)?.y === c.y + 1);
  const tiles = [...cells_.values()].map((c) => {
    const luck = (Math.imul(c.x, 73856093) ^ Math.imul(c.z, 19349663)) >>> 0;
    const r = (luck ^ (luck >>> 13)) % 100;
    const slab = higher(c);
    // Ragged at the edges, so it looks walked and not drawn.
    const want = slab ? 'cobblestone' : c.far ? (r < 45 ? 'dirt_path' : r < 65 ? 'cobblestone' : r < 75 ? 'gravel' : '') : r < 65 ? 'dirt_path' : r < 85 ? 'cobblestone' : 'gravel';
    return [c.x, c.y, c.z, want, slab ? 1 : 0, c.i];
  }).sort((a, b) => a[5] - b[5]);
  const lamps = [];
  for (let i = 6, s = 1; i < n - 1; i += 8, s = -s) {
    const [a, b] = [line[i - 1], line[i + 1]];
    const [ox, oz] = a.x === b.x ? [2, 0] : a.z === b.z ? [0, 2] : [2 * Math.sign(b.z - a.z), -2 * Math.sign(b.x - a.x)];
    for (const k of [s, -s]) {
      const [x, z] = [line[i].x + ox * k, line[i].z + oz * k];
      const g = groundAt(x, z, line[i].y);
      if (g === null || Math.abs(g - line[i].y) > 1 || cells_.has(`${x},${z}`) || footprint(new Vec3(x, g + 1, z), 1, h)) continue;
      lamps.push([x, g + 1, z]);
      break;
    }
  }
  mine.path = { dimension: plain(bot.game.dimension), key: `${key(h.door)}>${to.x},${to.z}`, tiles, lamps };
  save();
}
async function growPath(me) {
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa');
  if (!mine.path || !mine.path.key.startsWith(`${key(h.door)}>`)) { me.progress = 'desenhando o caminho'; await drawPath(me); }
  const at = ([x, y, z], k = 0) => bot.blockAt(new Vec3(x, y + k, z));
  const soil = /^(grass_block|dirt|coarse_dirt|podzol|mycelium|rooted_dirt|dirt_path)$/;
  const clear = (t) => [1, 2, 3].every((k) => { const b = at(t, k); return !b || b.name.endsWith('air') || (k === 1 && t[4] && /_slab$/.test(b.name)) || (!t[3] && b.boundingBox === 'empty'); });
  const good = (t) => {
    const b = at(t);
    if (!b) return true;  // out of sight: its turn comes when she is near
    if (!clear(t) || (t[4] && !/_slab$/.test(at(t, 1)?.name || ''))) return false;
    return t[3] === '' ? solid(b) : b.name === t[3] || (t[3] === 'dirt_path' && solid(b) && !soil.test(b.name));
  };
  const { tiles, lamps } = mine.path;
  const lacking = {};
  const problems = [];
  const oops = (e) => { check(me); if (problems.length < 4) problems.push(e.message); };
  const stock = async () => {
    const need = (n) => tiles.filter((t) => t[3] === n && !good(t)).length;
    const steps = tiles.filter((t) => t[4] && !/_slab$/.test(at(t, 1)?.name || '')).length;
    await bring({ cobblestone: Math.min(128, need('cobblestone') + Math.ceil(steps / 2) + 2), gravel: Math.min(64, need('gravel')), cobblestone_slab: steps, dirt: 16 }, me);
    if (count('cobblestone_slab') < steps) await ops.craft({ item: 'cobblestone_slab', count: steps - count('cobblestone_slab') }, me).catch(oops);
    if (!bestOf('shovel')) await ops.gear({ tools: ['shovel'] }, me).catch(() => check(me));
  };
  await stock();
  let laid = 0;
  const failed = new Map();
  for (let pass = 0; pass < 3; pass++) {
    const todo = tiles.filter((t) => (!at(t) || !good(t)) && (failed.get(t) || 0) < 2);
    if (!todo.length) break;
    for (const t of todo) {
      check(me);
      if (night()) return { laid, unfinished: 'anoiteceu: continua de manhã' };
      me.progress = `caminho: ${tiles.filter((q) => at(q) && good(q)).length}/${tiles.length}`;
      const [x, y, z, want, slab] = t;
      const p = new Vec3(x, y, z);
      try {
        if (!at(t)) await travel(x, y + 1, z, me);
        if (good(t)) continue;
        for (const k of [3, 2, 1]) { const b = at(t, k); if (b && !b.name.endsWith('air') && !(k === 1 && slab && /_slab$/.test(b.name)) && (want || b.boundingBox !== 'empty')) await dig(b); }
        if (empty(at(t))) {  // up from the first solid block under it
          let low = 1;
          while (low < 5 && empty(at(t, -low))) low++;
          for (let k = low - 1; k >= 1; k--) await place('dirt', p.offset(0, -k, 0));
          await place(count(want) ? want : 'dirt', p);
        }
        const name = at(t).name;
        const tile = want && want !== 'dirt_path' && !count(want) && name !== want ? 'dirt_path' : want;  // short of stone or gravel: trodden earth does too
        if (tile === 'dirt_path') {
          if (soil.test(name) && name !== 'dirt_path') { await near(p); await bot.equip(bestOf('shovel'), 'hand'); await useTool(at(t)); }
          if (want !== 'dirt_path') { lacking[want] = (lacking[want] || 0) + 1; t[3] = 'dirt_path'; }
        } else if (tile && name !== tile) { await dig(at(t)); await place(tile, p); }
        if (slab && !/_slab$/.test(at(t, 1)?.name || '')) { if (count('cobblestone_slab')) await place('cobblestone_slab', p.offset(0, 1, 0)); else { lacking.cobblestone_slab = (lacking.cobblestone_slab || 0) + 1; failed.set(t, 2); } }
        if (good(t)) laid++; else failed.set(t, (failed.get(t) || 0) + 1);
      } catch (e) { oops(e); failed.set(t, (failed.get(t) || 0) + 1); }
    }
  }
  let lit = 0;
  const dark = lamps.filter((l) => at(l) && !(/_fence$/.test(at(l).name) && /torch$|lantern$/.test(at(l, 1)?.name || '')));
  if (dark.length) {
    const fence = () => bot.inventory.items().map((i) => i.name).find((n) => /_fence$/.test(n));
    const posts = dark.filter((l) => !/_fence$/.test(at(l).name)).length;
    if (!fence() || count(fence()) < posts) { const w = planks() || 'oak_planks'; await bring({ [w.replace('_planks', '_fence')]: posts }, me); if (!fence() || count(fence()) < posts) { await bring({ [w]: 2 * dark.length + 2, stick: dark.length + 1 }, me); await ops.craft({ item: w.replace('_planks', '_fence'), count: posts }, me).catch(oops); } }
    await bring({ torch: dark.length }, me);
    if (count('torch') < dark.length) { await bring({ coal: 2, stick: 2 }, me); await ops.craft({ item: 'torch', count: dark.length }, me).catch(() => check(me)); }
    for (const l of dark) {
      check(me);
      me.progress = `caminho: poste ${lit + 1}/${dark.length}`;
      const p = new Vec3(...l);
      try {
        if (!/_fence$/.test(at(l).name)) { if (!fence()) { lacking.fence = (lacking.fence || 0) + 1; continue; } if (!at(l).name.endsWith('air')) await dig(at(l)); await place(fence(), p); }
        if (!count('torch')) { lacking.torch = (lacking.torch || 0) + 1; continue; }
        if (await place('torch', p.offset(0, 1, 0))) lit++;
      } catch (e) { oops(e); }
    }
  }
  save();
  await pickUp(8, me).catch(() => check(me));
  const wrong = tiles.filter((t) => at(t) && !good(t)).length;
  return { finished: !wrong, tiles: tiles.length, laid, lamps: lamps.length, lit, ...(wrong ? { wrong } : {}), ...(problems.length ? { problems } : {}), ...(Object.keys(lacking).length ? { lacking } : {}) };
}

// ---- decoration: a little a day. Flowers along the walls and the path, a few trees left to stand, pots by the door, paintings inside ----
const FLOWERS = ['poppy', 'dandelion', 'cornflower', 'allium', 'azure_bluet', 'oxeye_daisy', 'blue_orchid', 'lily_of_the_valley', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip'];
async function decorate(me) {
  const h = await goHome(me);
  if (!h) throw new Error('não acho a sua casa');
  const did = {};
  const problems = [];
  const oops = (e) => { check(me); if (problems.length < 5 && !problems.includes(e.message)) problems.push(e.message); };
  const y = h.door.y;
  const path = new Set((mine.path?.tiles || []).map(([x, , z]) => `${x},${z}`));
  const lamp = new Set((mine.path?.lamps || []).map(([x, , z]) => `${x},${z}`));
  const front = (p) => Math.abs((p.x - h.door.x) * h.out[1]) + Math.abs((p.z - h.door.z) * h.out[0]) < 2 && ((p.x - h.door.x) * h.out[0] + (p.z - h.door.z) * h.out[1]) > 0;
  const grass = (x, z, y0) => { for (let k = 2; k >= -3; k--) { const b = bot.blockAt(new Vec3(x, y0 + k, z)); if (b && b.boundingBox === 'block') return /^(grass_block|dirt)$/.test(b.name) && empty(bot.blockAt(new Vec3(x, y0 + k + 1, z))) && !wet(new Vec3(x, y0 + k + 1, z)) ? new Vec3(x, y0 + k + 1, z) : null; } return null; };
  const flowerIds = FLOWERS.map((n) => bot.registry.blocksByName[n]?.id).filter((n) => n !== undefined);
  const potsWanted = [1, -1].map((s) => new Vec3(h.door.x + h.out[0] + (h.out[1] ? 2 * s : 0), y, h.door.z + h.out[1] + (h.out[0] ? 2 * s : 0)));
  // Beds: every other cell along the walls, and a line of them just off the edge of the path.
  const beds = [];
  for (let x = h.x1 - 1; x <= h.x2 + 1; x++) for (const z of [h.z1 - 1, h.z2 + 1]) if ((x + z) % 2 === 0) beds.push([x, z, y]);
  for (let z = h.z1; z <= h.z2; z++) for (const x of [h.x1 - 1, h.x2 + 1]) if ((x + z) % 2 === 0) beds.push([x, z, y]);
  for (const [x, ty, z, , , i] of mine.path?.tiles || []) if (i % 3 === 0) for (const d of SIDEWAYS) { const [a, b] = [x + d.x, z + d.z]; if (!path.has(`${a},${b}`) && !lamp.has(`${a},${b}`)) beds.push([a, b, ty + 1]); }
  const spots = [];
  let have = 0;
  for (const [x, z, y0] of beds) {
    const p = grass(x, z, y0);
    if (!p || front(p) || footprint(p, 0, h) || nextDoor(p, 1) || path.has(`${x},${z}`) || potsWanted.some((q) => q.x === x && q.z === z)) continue;
    if (flowerIds.includes(bot.blockAt(p).type) || FLOWERS.includes(bot.blockAt(p)?.name)) { have++; continue; }
    if (!spots.some((q) => q.equals(p))) spots.push(p);
  }
  const mineFlowers = () => bot.inventory.items().filter((i) => FLOWERS.includes(i.name));
  const inHand = () => mineFlowers().reduce((n, i) => n + i.count, 0);
  const isPot = (b) => /^flower_pot$|^potted_/.test(b?.name || '');
  const want = Math.min(12, Math.max(0, 40 - have), spots.length) + potsWanted.filter((p) => bot.blockAt(p)?.name === 'flower_pot').length + 2;
  if (!night() && inHand() < want) {
    me.progress = 'colhendo flores';
    await emptyBundles(me);
    for (const n of FLOWERS) if (inHand() < want && inChests(n, 64)) await bring({ [n]: Math.min(4, inChests(n, 64)) }, me).catch(oops);
    const wild = bot.findBlocks({ matching: flowerIds, maxDistance: 64, count: 60 }).filter((p) => !nextDoor(p, 4) && !beds.some(([x, z]) => x === p.x && z === p.z) && !footprint(p, 3, h));
    for (const p of wild.slice(0, want - inHand())) { try { await dig(bot.blockAt(p)); await pickUp(4, me); } catch (e) { oops(e); } }
  }
  me.progress = 'plantando flores';
  let flowers = 0;
  spots.sort((a, b) => a.distanceTo(h.door) - b.distanceTo(h.door));
  for (const p of spots.slice(0, 30)) {
    if (flowers >= 12 || have + flowers >= 40 || inHand() <= 2) break;
    const kinds = mineFlowers();
    const f = kinds[(Math.abs(p.x * 7 + p.z * 13)) % kinds.length];
    try { const b = bot.blockAt(p); if (b && !b.name.endsWith('air')) await dig(b); if (await place(f.name, p)) flowers++; } catch (e) { oops(e); }
  }
  if (flowers) did.flowers = flowers;

  mine.trees = (mine.trees || []).filter((t) => { const b = bot.blockAt(new Vec3(t.x, t.y, t.z)); return !b || /_(sapling|log)$/.test(b.name); });
  if (!night() && mine.trees.length < 3) {
    const all = ['cherry', 'birch', 'oak', 'spruce', 'acacia', 'jungle'].map((w) => `${w}_sapling`).filter((n) => count(n) + inChests(n, 64));
    const sapling = all.find((n) => !mine.trees.some((t) => t.kind === n)) || all[0];
    if (sapling) {
      await bring({ [sapling]: 1 }, me).catch(oops);
      const near_ = [];
      for (let x = h.x1 - 12; x <= h.x2 + 12; x += 2) for (let z = h.z1 - 12; z <= h.z2 + 12; z += 2) {
        const p = grass(x, z, y);
        if (!p || footprint(p, 5, h) || nextDoor(p, 5) || mine.trees.some((t) => Math.hypot(t.x - x, t.z - z) < 8) || [...path].some((k) => { const [a, b] = k.split(',').map(Number); return Math.abs(a - x) < 4 && Math.abs(b - z) < 4; })) continue;
        near_.push(p);
      }
      for (const p of near_.sort((a, b) => a.distanceTo(h.door) - b.distanceTo(h.door)).slice(0, 12)) {
        const r = await ops.plant({ seed: sapling, boxes: [{ x1: p.x, y1: p.y - 1, z1: p.z }] }, me).catch((e) => { oops(e); return {}; });
        if (r.planted) { mine.trees.push({ ...short(p), kind: sapling }); did.tree = sapling; break; }
      }
    } else problems.push('sem muda para árvore de enfeite');
  }

  // Columns off the corners of the house: quartz if she has it, else cut copper, with a light on top.
  const columns = [];
  for (const [x, z] of [[h.x1 - 3, h.z1 - 3], [h.x2 + 3, h.z1 - 3], [h.x1 - 3, h.z2 + 3], [h.x2 + 3, h.z2 + 3]]) {
    const g = groundAt(x, z, y - 1) ?? [1, 0, -1, -2, -3].map((k) => y - 1 + k).find((k) => /^(quartz_pillar|cut_copper)$/.test(bot.blockAt(new Vec3(x, k + 1, z))?.name || '') && solid(bot.blockAt(new Vec3(x, k, z))));
    if (g === null || g === undefined || Math.abs(g + 1 - y) > 3 || path.has(`${x},${z}`) || lamp.has(`${x},${z}`) || footprint(new Vec3(x, g + 1, z), 0, h) || (mine.rail?.cells || []).some((c) => c[0] === x && c[2] === z)) continue;
    columns.push(new Vec3(x, g + 1, z));
  }
  const pillar = (b) => /^(quartz_pillar|cut_copper)$/.test(b?.name || '');
  const bare = columns.filter((p) => !pillar(bot.blockAt(p)) || !pillar(bot.blockAt(p.offset(0, 1, 0))) || !/lantern$|torch$/.test(bot.blockAt(p.offset(0, 2, 0))?.name || ''));
  if (bare.length && !night()) {
    const all = (n) => count(n) + inChests(n, 64);
    const make = async (item, n) => { if (count(item) < n) await ops.craft({ item, count: n - count(item) }, me).catch(oops); };
    const lack = bare.flatMap((p) => [p, p.offset(0, 1, 0)]).filter((p) => !pillar(bot.blockAt(p))).length;
    const white = 2 * Math.floor((all('quartz_pillar') + all('quartz_block') + Math.floor(all('quartz') / 4)) / 2);
    const red = 4 * Math.floor(Math.max(0, all('copper_ingot') - 24) / 36) + all('cut_copper');  // the rest stays for gear and rails
    const [stuff, n] = white >= 2 ? ['quartz_pillar', Math.min(lack, white)] : ['cut_copper', Math.min(lack, red)];
    if (lack && n) {
      me.progress = 'erguendo colunas';
      await bring({ [stuff]: n }, me).catch(oops);
      if (count(stuff) < n) {
        const base = stuff === 'cut_copper' ? 'copper_block' : 'quartz_block';
        const k = stuff === 'cut_copper' ? 4 * Math.ceil((n - count(stuff)) / 4) : 2 * Math.ceil((n - count(stuff)) / 2);
        await bring({ [base]: k }, me).catch(oops);
        if (count(base) < k) { const [raw, each] = stuff === 'cut_copper' ? ['copper_ingot', 9] : ['quartz', 4]; await bring({ [raw]: each * (k - count(base)) }, me).catch(oops); await make(base, k); }
        await make(stuff, n);
      }
    }
    const lights = bare.filter((p) => !/lantern$|torch$/.test(bot.blockAt(p.offset(0, 2, 0))?.name || '')).length;
    await bring({ copper_lantern: lights, lantern: lights, torch: lights }, me).catch(oops);
    if (count('copper_lantern') + count('lantern') < lights && all('copper_ingot') >= 4 && bot.registry.itemsByName.copper_lantern) {
      const k = lights - count('copper_lantern') - count('lantern');
      await bring({ copper_ingot: k, coal: 1, stick: 1 }, me).catch(oops);
      await make('copper_nugget', 9 * Math.min(k, count('copper_ingot')));
      await make('copper_torch', k);
      await make('copper_lantern', count('copper_lantern') + Math.min(k, Math.floor(count('copper_nugget') / 8)));
    }
    for (const p of bare) {
      try {
        for (const q of [p, p.offset(0, 1, 0)]) { const b = bot.blockAt(q); if (pillar(b)) continue; const has = count(stuff) ? stuff : ['quartz_pillar', 'cut_copper'].find((k) => count(k)); if (!has) break; if (!b.name.endsWith('air')) await dig(b); await place(has, q, 'down'); }
        const top = p.offset(0, 2, 0);
        const light = ['copper_lantern', 'lantern', 'torch'].find((k) => count(k));
        if (pillar(bot.blockAt(p.offset(0, 1, 0))) && light && empty(bot.blockAt(top)) && await place(light, top, 'down')) did.columns = (did.columns || 0) + 1;
      } catch (e) { oops(e); }
    }
    if (lack && !n) problems.push('coluna: falta quartzo (nether_trip) ou cobre (60 copper_ingot)');
  }

  const pots = potsWanted.filter((p) => { const b = bot.blockAt(p); return !isPot(b) && empty(b) && !wet(p) && solid(bot.blockAt(p.offset(0, -1, 0))) && !blocksDoor(p); });
  if (pots.length) {
    await bring({ flower_pot: pots.length }, me).catch(oops);
    if (count('flower_pot') < pots.length) {
      const bricks = 3 * (pots.length - count('flower_pot'));
      await bring({ brick: bricks }, me).catch(oops);
      if (count('brick') >= 3) await ops.craft({ item: 'flower_pot', count: Math.floor(count('brick') / 3) }, me).catch(oops);
      else {
        await bring({ clay_ball: bricks, coal: 1 }, me).catch(oops);
        const fire = bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 32 });
        const fuel = ['coal', 'charcoal'].find((k) => count(k)) || planks();
        if (count('clay_ball') >= 3 && fire && fuel && !mine.oven) await ops.smelt({ ...short(fire.position), item: 'clay_ball', fuel, count: bricks }, me).catch(oops);
        else if (count('clay_ball') < 3) problems.push('pote de flor: falta argila (clay_ball, na beira de rio) para 3 brick');
      }
    }
    for (const p of pots) if (count('flower_pot')) { try { const b = bot.blockAt(p); if (!b.name.endsWith('air')) await dig(b); if (await place('flower_pot', p)) did.pots = (did.pots || 0) + 1; } catch (e) { oops(e); } }
  }
  for (const p of potsWanted) if (bot.blockAt(p)?.name === 'flower_pot' && inHand()) { try { await near(p); await bot.equip(mineFlowers()[0], 'hand'); await bot.activateBlock(bot.blockAt(p)); await sleep(300); if (/^potted_/.test(bot.blockAt(p)?.name || '')) did.potted = (did.potted || 0) + 1; } catch (e) { oops(e); } }

  // On the inside of the walls, at the height of the eyes, one a storey first.
  const hung = () => Object.values(bot.entities).filter((e) => /painting|item_frame/.test(e.name || '') && within(h, e.position.floored()));
  const goal = Math.min(4, 2 * Math.max(1, h.slabs?.length || 1));
  if (hung().length < goal) {
    const need = Math.min(2, goal - hung().length);
    await bring({ painting: need }, me).catch(oops);
    if (count('painting') < need) {
      const wool = [...new Set([...bot.inventory.items().map((i) => i.name), ...myChests(64).flatMap((c) => Object.keys(c.known?.items || {}))])].find((n) => /_wool$/.test(n));
      if (!wool) problems.push('quadro: falta 1 lã (ovelha)');
      else { await bring({ [wool]: need - count('painting'), stick: 8 * need }, me).catch(oops); if (count('stick') < 8) await ops.craft({ item: 'stick', count: 8 * need }, me).catch(oops); await ops.craft({ item: 'painting', count: Math.min(need, count(wool)) }, me).catch(oops); }
    }
    const walls = [];
    for (const floor of [h.door.y, ...(h.slabs || []).map((k) => k + 1)]) for (let x = h.x1 + 1; x < h.x2; x++) for (let z = h.z1 + 1; z < h.z2; z++) for (const d of SIDEWAYS) {
      const p = new Vec3(x, floor + 1, z);
      const w = p.plus(d);
      if (!within(h, p) || (w.x > h.x1 && w.x < h.x2 && w.z > h.z1 && w.z < h.z2)) continue;
      if (!empty(bot.blockAt(p)) || !fullCube(bot.blockAt(w)) || w.distanceTo(h.door) < 3 || hung().some((e) => e.position.distanceTo(p.offset(0.5, 0.5, 0.5)) < 3)) continue;
      walls.push({ w, d, p });
    }
    for (let k = 0; count('painting') && k < 6 && walls.length && hung().length < goal; k++) {
      check(me);
      const { w, d, p } = walls.splice(Math.floor(walls.length / 2), 1)[0];
      if (hung().some((e) => e.position.distanceTo(p.offset(0.5, 0.5, 0.5)) < 3)) continue;
      const before = count('painting');
      try { await walk(new goals.GoalNear(p.x, p.y - 1, p.z, 1), 15000).catch(() => check(me)); await near(w); await bot.equip(itemNamed('painting'), 'hand'); await bot.lookAt(w.offset(0.5 - d.x * 0.5, 0.5, 0.5 - d.z * 0.5), true); await sleep(150); await bot.activateBlock(bot.blockAt(w), d.scaled(-1)); await sleep(500); if (count('painting') < before) did.paintings = (did.paintings || 0) + 1; else oops(new Error(`quadro não ficou em ${key(w)}`)); } catch (e) { oops(e); }
    }
  }
  save();
  return { did, ...(problems.length ? { problems } : {}), garden: { flowers: have + flowers, trees: mine.trees.length, pictures: hung().length } };
}

const DAILY = {
  async casa(me) {
    const h = await goHome(me);
    if (!h || (mine.home && !mine.home.roofed)) { const r = await growHouse({}, me); return r.finished ? 'construída' : `em obra, andar ${r.storey || 1}${r.still_need ? `, falta ${JSON.stringify(r.still_need)}` : ''}`; }
    const did = [];
    const rep = houseReport(h);
    if (Object.keys(rep.missing).length || rep.entrance !== 'livre') { const r = await mendHouse(me); did.push(`${r.fixed} blocos consertados${r.still_need ? `, falta ${JSON.stringify(r.still_need)}` : ''}`); }
    const has = (re) => houseReport(readHouse(h.door) || h).things_inside.some((t) => re.test(t));
    for (const [re, item] of [[/_bed /, 'bed'], [/chest |barrel /, 'chest'], [/crafting_table /, 'crafting_table'], [/furnace |smoker /, 'furnace']]) if (!has(re)) { try { await ops.furnish({ item }, me); did.push(`pus ${item}`); } catch (e) { check(me); did.push(`${item}: ${e.message}`); } }
    if (!mine.move && strayChests(h).length) { const r = await tidyChests(me).catch((e) => { check(me); return { problem: e.message }; }); did.push(`baús: ${r.moved || 0} arrumados${r.finished ? '' : `, ${r.still_out_of_place ?? 'alguns'} ainda fora do lugar${r.problem ? ` (${r.problem})` : ''}`}`); }
    if (rep.todo.some((t) => /escura/.test(t))) await ops.furnish({ item: 'torch' }, me).then(() => did.push('pus tocha'), () => check(me));
    const lit = darkSpots(h).length ? await lightUp(me).catch((e) => { check(me); return { problem: e.message }; }) : {};
    if (lit.torches || lit.still_need) did.push(`luz em volta: ${lit.torches || 0} tochas, ${lit.dark_left} lugares escuros${lit.still_need ? `, falta ${lit.still_need}` : ''}`);
    // A room against the house that a creeper opened, or left half done.
    for (const r of mine.move ? [] : roomsOf(h).filter((q) => q.side)) {
      const { shell } = drawRoom(r, h);
      if (shell.some((k) => k.want && !fits(k) && openFaces(k.p).length)) { const w = await workRoom(r, h, me).catch((e) => { check(me); return { problem: e.message }; }); did.push(`${r.kind}: ${w.problem || (w.still_need ? `falta ${JSON.stringify(w.still_need)}` : 'fechado')}`); }
    }
    if (mine.blasts?.holes.length && !mine.move) { const n = await mendGround(me).catch((e) => { check(me); return 0; }); if (n || mine.blasts.holes.length) did.push(`crateras de creeper: ${n} blocos fechados${mine.blasts.holes.length ? `, faltam ${mine.blasts.holes.length}` : ''}`); }
    if (mine.yard && !mine.move) {  // a cleaning begun goes to the end
      const r = await cleanYard({}, me).catch((e) => { check(me); return { problem: e.message }; });
      did.push(`limpeza em volta de casa: ${r.finished ? 'pronta' : r.problem || `faltam ${r.left?.length || 0} obras e ${r.holes_left || 0} buracos`}`);
    }
    for (const r of mine.move ? [] : roomsOf(h).filter((q) => q.floor === 0 && !q.done)) {  // a cellar begun is dug to the end
      const w = await workRoom(r, h, me).catch((e) => { check(me); return { problem: e.message }; });
      did.push(`porão: ${w.finished ? 'pronto' : w.problem || (w.still_need ? `falta ${JSON.stringify(w.still_need)}` : 'continua amanhã')}`);
    }
    // The other houses around: closed up again if something is missing.
    for (const k of mine.move ? [] : mine.houses.filter((q) => q !== mine.home && q.roofed && away2(q) <= NEARBY)) {
      try {
        await travel(k.x + (k.size >> 1), k.y + 1, k.north ? k.z - 1 : k.z + k.size, me);
        const o = readHouse();
        const need = o && houseReport(o);
        if (need && (Object.keys(need.missing).length || need.entrance !== 'livre')) did.push(`casa em ${k.x},${k.z}: ${(await mendHouse(me)).fixed} blocos consertados`);
      } catch (e) { check(me); did.push(`casa em ${k.x},${k.z}: ${e.message}`); }
    }
    return did.join('; ') || 'inteira';
  },
  async horta(me) {
    await goHome(me);
    const all = mine.farm ? await eachFarm(me, (f) => growFarm({ x: f.x, z: f.z }, me)) : [await growFarm({}, me)];
    const c = await ops.harvest({}, me);
    await goHome(me);
    const bread = await bakeBread(me);
    const each = all.map((r) => (r.problem ? r.problem : `${r.finished === false ? `falta ${JSON.stringify(r.still_need)}` : 'completa'}, plantei ${r.planted}${r.problems ? ` (${r.problems[0]})` : ''}`));
    return `${all.length > 1 ? `${all.length} hortas: ` : ''}${each.join('; ')}, colhi ${c.harvested}${bread ? `, ${bread} pães` : ''}`;
  },
  async comida(me) {
    if (onHer() >= 16) return `${onHer()} comigo`;
    const r = await getFood(16, me);
    return `${r.food_items} comigo, ${r.in_chests} nos baús`;
  },
  async madeira(me) {
    const have = inStock(/_(log|stem)$/) + Math.floor(inStock(/_planks$/) / 4);
    let got = 0;
    if (have < 64) {
      const ids = bot.registry.blocksArray.filter((b) => /^(oak|birch|spruce|jungle|acacia|dark_oak|cherry|pale_oak|mangrove)_log$/.test(b.name)).map((b) => b.id);
      const tree = bot.findBlocks({ matching: ids, maxDistance: RANGE, count: 64 }).find((p) => mayDig(bot.blockAt(p)) && !owns(bot.blockAt(p)) && !footprint(p, 1));
      if (!tree) return `${have} toras, nenhuma árvore por perto`;
      got = (await ops.collect({ block: bot.blockAt(tree).name, count: 32 }, me)).got;
    }
    // A sapling for what was cut, in rows, away from her places.
    const sapling = bot.inventory.items().map((i) => i.name).find((n) => /_sapling$/.test(n) && !/dark_oak|pale_oak/.test(n)) || Object.keys(Object.assign({}, ...myChests(64).map((c) => c.known?.items || {}))).find((n) => /^(oak|birch|spruce)_sapling$/.test(n));
    let planted = 0;
    if (sapling && got) {
      await bring({ [sapling]: 6 }, me);
      const at = bot.entity.position.floored();
      const spots = [];
      for (let x = -15; x <= 15; x += 5) for (let z = -15; z <= 15; z += 5) for (let y = 3; y >= -4; y--) {
        const p = new Vec3(at.x + x, at.y + y, at.z + z);
        if (/^(grass_block|dirt)$/.test(bot.blockAt(p)?.name || '') && empty(bot.blockAt(p.offset(0, 1, 0))) && !wet(p.offset(0, 1, 0)) && !footprint(p, 5)) { spots.push(p); break; }
      }
      spots.sort((a, b) => a.distanceTo(at) - b.distanceTo(at));
      if (spots.length) planted = (await ops.plant({ seed: sapling, boxes: spots.slice(0, Math.min(10, count(sapling))).map((p) => ({ x1: p.x, y1: p.y, z1: p.z })) }, me).catch(() => { check(me); return { planted: 0 }; })).planted;
    }
    return `${have + got} toras${got ? `, cortei ${got}` : ''}${planted ? `, plantei ${planted} mudas` : ''}`;
  },
  async forno(me) {
    await goHome(me);
    const did = [];
    const fire = bot.findBlock({ matching: ['furnace', 'blast_furnace'].map((n) => bot.registry.blocksByName[n].id), maxDistance: 32 });
    if (fire && ovenDue()) await emptyOven(me).catch(() => check(me));
    if (fire && !mine.oven) for (const n of ['raw_iron', 'raw_gold', 'raw_copper', ...Object.keys(RAW), ...(inStock(/^glass$/) < 8 ? ['sand'] : [])]) {
      if (count(n) + inChests(n, 64) < 1) continue;
      await bring({ [n]: Math.min(20, count(n) + inChests(n, 64)), coal: 3 }, me);
      const fuel = ['coal', 'charcoal'].find((k) => count(k)) || planks();
      if (!fuel || !count(n)) continue;
      const r = await ops.smelt({ ...short(fire.position), item: n, fuel, count: 20 }, me).catch(() => { check(me); return {}; });
      if (r.made?.item) did.push(`${r.made.count} ${r.made.item}`);
      if (r.left_in) { did.push(`${r.left_in} ${n} assando`); break; }
    }
    const g = await ops.gear({}, me).catch(() => { check(me); return { made: [] }; });
    if (g.made.length) did.push(`fiz ${g.made.join(', ')}`);
    if (g.from_chest) did.push(`peguei ${g.from_chest.join(', ')}`);
    if (await makeBundles(me).catch(() => { check(me); return 0; })) did.push('fiz bundle');
    const s = await ops.store({}, me).catch(() => { check(me); return {}; });
    if (s.stored) did.push('guardei as sobras');
    return did.join('; ') || 'nada para assar nem fazer';
  },
  async caminho(me) {
    if (mine.move || mine.wish || !mine.farm) return 'ainda não: primeiro casa e horta';
    const r = await growPath(me);
    return r.unfinished || `${r.finished ? 'inteiro' : `faltam ${r.wrong}`}${r.laid ? `, pus ${r.laid}` : ''}${r.lit ? `, ${r.lit} postes` : ''}`;
  },
  async trilho(me) {
    const lines = allTracks().filter((t) => !t.deep || t.done);
    if (!lines.length) return 'não tem';
    if (mine.move) return 'ainda não: em mudança';
    await goHome(me);
    const did = [];
    for (const t of lines) { try { const r = await mendLine(t, me); if (r) did.push(`${t.deep ? 'túnel' : 'trilho'}: ${r}`); } catch (e) { check(me); did.push(`${t.deep ? 'túnel' : 'trilho'}: ${e.message}`); } }
    return did.join('; ') || 'inteiro';
  },
  async enfeite(me) {
    if (mine.move || mine.wish) return 'ainda não: em mudança';
    const r = await decorate(me);
    return `${Object.entries(r.did).map(([k, n]) => `${k} ${n}`).join(', ') || 'nada novo'}${r.problems ? ` (${r.problems[0]})` : ''}`;
  },
};

function dayLeft() {
  const n = bot.time.day;
  if (!mine.day || mine.day.n !== n) mine.day = { n, done: {}, before: mine.day?.done };
  return Object.keys(DAILY).filter((t) => !mine.day.done[t]);
}

// What was left in the furnace: taken out when it is ready, and what it allows is made at once.
const ovenDue = () => mine.oven && mine.oven.dimension === plain(bot.game.dimension) && Date.now() > mine.oven.ready && Math.hypot(mine.oven.x - bot.entity.position.x, mine.oven.z - bot.entity.position.z) < 80;
async function emptyOven(me) {
  const p = new Vec3(mine.oven.x, mine.oven.y, mine.oven.z);
  mine.oven = null;
  save();
  me.progress = 'recolhendo da fornalha';
  if (p.distanceTo(bot.entity.position) > 20) await travel(p.x, p.y, p.z, me);
  if (!/furnace$/.test(bot.blockAt(p)?.name || '')) return { note: 'a fornalha não está mais lá' };
  await near(p);
  const f = await bot.openFurnace(bot.blockAt(p));
  let got = null;
  try { got = f.outputItem(); if (got) await f.takeOutput(); } finally { f.close(); }
  const g = got && /_ingot$/.test(got.name) ? await ops.gear({}, me).catch(() => { check(me); return { made: [] }; }) : { made: [] };
  return { collected: got ? { item: got.name, count: got.count } : 'nada', ...(g.made.length ? { made: g.made } : {}) };
}

async function doDay(me) {
  if (night() && mine.day.slept !== mine.day.n && !(mine.pit?.since ?? null) && (mine.bed || bot.inventory.items().some((i) => /_bed$/.test(i.name)))) {
    mine.day.slept = mine.day.n;
    me.progress = 'indo dormir';
    await ops.sleep({}, me).catch(() => check(me));
  }
  for (const t of dayLeft()) {
    check(me);
    if (night() && t !== 'forno') continue;  // out of doors: in the morning
    me.day = t;
    try { mine.day.done[t] = await DAILY[t](me) || 'feito'; } catch (e) { check(me); mine.day.done[t] = `não deu: ${e.message}`; }
    save();
  }
  return { day: mine.day.n, checklist: mine.day.done, note: 'rotina do dia pronta: agora é tempo livre, construa ou explore algo seu' };
}

// ---- rubbish: she decides what is, once a day; here it is only kept from being something of worth, and thrown where nobody picks it up ----
const WORTH = /diamond|netherite|emerald|gold|iron_ingot|iron_block|raw_iron|copper_ingot|redstone|lapis|obsidian|ender|blaze|nether_star|totem|elytra|trident|shulker|enchant|book|saddle|name_tag|potion|music_disc|template|shield|bucket|_bed$|chest$|^slimefun|heart_of|spawner|beacon/;
const spareTools = () => {
  const all = {};
  const add = (n, k) => { if (/_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/.test(n) && TIERS.indexOf(n.split('_')[0]) >= 0) all[n] = (all[n] || 0) + k; };
  for (const i of bot.inventory.items()) if (!Object.keys(COST).some((k) => bestOf(k)?.slot === i.slot)) add(i.name, i.count);
  for (const c of myChests(64)) for (const [n, k] of Object.entries(c.known?.items || {})) add(n, k);
  return all;
};
function rubbishDue() {
  if (mine.move || mine.wish || mine.rubbish === bot.time.day || !myChests(64).length) return null;
  const t = Object.entries(spareTools()).map(([n, k]) => `${k} ${n}`).join(', ');
  const full = myChests(64).filter((c) => c.known && c.known.free === 0);
  const sum = {};
  for (const c of full) for (const [n, k] of Object.entries(c.known.items)) sum[n] = (sum[n] || 0) + k;
  const bulk = Object.entries(sum).filter(([n, k]) => k > 128 && !WORTH.test(n)).map(([n, k]) => `${k} ${n}`).join(', ');
  return `hoje ainda não avaliou o lixo: olhe inventário e baús e chame throw_away com o que não serve (nada: items vazio)${t ? `. Ferramentas e armaduras guardadas ou repetidas: ${t}` : ''}${bulk ? `. Baús cheios, com ${bulk}: em throw_away um count maior que o que está com você tira o resto dos baús` : ''}`;
}
// Open lava under the sky and a place to throw from, two or three blocks off and never lower than it.
function lavaPit() {
  const open = (p) => { const b = bot.blockAt(p); return b && b.name.endsWith('air') && b.skyLight > 8; };
  const pools = bot.findBlocks({ matching: bot.registry.blocksByName.lava.id, maxDistance: 48, count: 60 }).filter((p) => open(p.offset(0, 1, 0)) && !nextDoor(p));
  for (const p of pools.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))) for (const d of SIDEWAYS) for (const y of [1, 2]) {
    const q = p.plus(d.scaled(3)).offset(0, y, 0);
    const dry = [-1, 0, 1].every((x) => [-1, 0, 1].every((z) => [-1, 0, 1].every((k) => bot.blockAt(q.offset(x, k, z))?.name !== 'lava')));
    if (dry && solid(bot.blockAt(q.offset(0, -1, 0))) && open(q) && open(q.offset(0, 1, 0)) && [1, 2].every((k) => empty(bot.blockAt(p.plus(d.scaled(k)).offset(0, y, 0))))) return { p, from: q };
  }
  return null;
}
async function throwAway(list, me) {
  const left = {};
  const refused = {};
  for (const { item, count: k } of list) {
    const n = plain(item);
    if (WORTH.test(n) || (bot.registry.foodsByName[n] && !BAD_FOOD.has(n)) || !bot.registry.itemsByName[n]) refused[n] = 'tem valor ou não é item comum: fica';
    else left[n] = Math.floor(clamp(k, 1, 999, 999));
  }
  const thrown = {};
  let where = '';
  const mineToThrow = () => {
    const best = new Set([...Object.keys(COST), ...Object.keys(ARMOR)].map((k) => bestOf(k)?.slot));
    return bot.inventory.items().filter((i) => i.slot >= 9 && i.slot < 45 && left[i.name] > 0 && idOf(i) === i.name && !(i.enchants || []).length && !best.has(i.slot)).sort((a, b) => lasts(a) - lasts(b));
  };
  for (let trip = 0; trip < 4 && Object.values(left).some((k) => k > 0); trip++) {
    for (const c of myChests(64)) {
      check(me);
      const short_ = (n) => left[n] - mineToThrow().filter((i) => i.name === n).reduce((a, i) => a + i.count, 0);
      if (bot.inventory.emptySlotCount() <= 2) break;
      if (c.known && !Object.keys(left).some((n) => c.known.items[n] && short_(n) > 0)) continue;
      me.progress = 'separando o lixo';
      await openChest(c.p, me, async (box) => {
        for (const i of box.containerItems().sort((a, b) => lasts(a) - lasts(b))) {
          const lack = left[i.name] > 0 && idOf(i) === i.name && !(i.enchants || []).length ? left[i.name] - slotsOf(box).filter((s) => s && s.name === i.name).reduce((a, s) => a + s.count, 0) : 0;
          if (lack > 0 && slotsOf(box).filter((s) => !s).length > 2) await click(i.slot, 0, 1);
        }
      }).catch(() => check(me));
    }
    if (!mineToThrow().length) break;
    me.progress = 'levando o lixo';
    const lava = lavaPit();
    let aim;
    let hole = null;
    if (lava) {
      await walk(new goals.GoalBlock(lava.from.x, lava.from.y, lava.from.z), 40000);
      aim = lava.p.offset(0.5, 1.2, 0.5);
    } else {
      if (!count('dirt')) await ops.collect({ block: 'dirt', count: 1 }, me).catch(() => check(me));  // the lid, before there is rubbish lying about to pick up with it
      const at = bot.entity.position.floored();
      const spots = [];
      for (let x = -24; x <= 24; x += 2) for (let z = -24; z <= 24; z += 2) for (let y = 4; y >= -5; y--) {
        const p = at.offset(x, y, z);
        if (!/^(grass_block|dirt)$/.test(bot.blockAt(p)?.name || '') || !empty(bot.blockAt(p.offset(0, 1, 0)))) continue;
        const deep = [1, 2].every((k) => NATURAL.has(bot.blockAt(p.offset(0, -k, 0))?.name) && SIDEWAYS.every((d) => solid(bot.blockAt(p.plus(d).offset(0, -k, 0)))) && !risky(p.offset(0, -k, 0)));
        if (deep && solid(bot.blockAt(p.offset(0, -3, 0))) && !footprint(p, 6) && !nextDoor(p)) spots.push(p);
        break;
      }
      hole = spots.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
      if (!hole) throw new Error('sem lava e sem chão livre para um buraco por aqui');
      await travel(hole.x + 1, hole.y + 1, hole.z, me);
      for (const k of [0, 1, 2]) await dig(bot.blockAt(hole.offset(0, -k, 0)));
      const side = SIDEWAYS.map((d) => hole.plus(d).offset(0, 1, 0)).find((q) => empty(bot.blockAt(q)) && solid(bot.blockAt(q.offset(0, -1, 0))));
      if (side) await walk(new goals.GoalBlock(side.x, side.y, side.z), 10000).catch(() => check(me));
      // What is dropped flies little: aimed at the ground a bit past the middle it falls in the middle.
      const me_ = bot.entity.position;
      const [dx, dz] = [hole.x + 0.5 - me_.x, hole.z + 0.5 - me_.z];
      aim = new Vec3(me_.x + dx * 1.25, hole.y + 1, me_.z + dz * 1.25);
    }
    where = lava ? `na lava em ${key(lava.p)}` : `enterrado em ${key(hole)}`;
    if (lava) bot.setControlState('sneak', true);
    await bot.lookAt(aim, true);
    await sleep(300);
    try {
      for (const i of mineToThrow()) {
        check(me);
        const k = Math.min(i.count, left[i.name]);
        if (k <= 0) continue;
        await bot.lookAt(aim, true);
        await sleep(100);
        if (k === i.count) await bot.tossStack(i); else await bot.toss(i.type, null, k);
        left[i.name] -= k;
        thrown[i.name] = (thrown[i.name] || 0) + k;
      }
    } finally { if (bot) bot.setControlState('sneak', false); }
    if (hole) { await sleep(600); if (count('dirt')) await place('dirt', hole).catch(() => check(me)); }
  }
  mine.rubbish = bot.time.day;
  save();
  const kept = Object.fromEntries(Object.entries(left).filter(([, k]) => k > 0 && k < 900));
  return { thrown, ...(where ? { where } : {}), ...(Object.keys(kept).length ? { not_found: kept } : {}), ...(Object.keys(refused).length ? { refused } : {}) };
}

function myAreas() {
  const out = whereabouts();
  if (mine.move) out.moving = `mudança em andamento (${mine.move.stage}): casa nova em ${mine.home.x},${mine.home.y},${mine.home.z}. Continua sozinha na rotina, ou com move_house; não construa outra casa nem desmonte nada dela`;
  const p = bot.entity.position;
  const dim = plain(bot.game.dimension);
  const farms = farmsHere();
  if (farms.length) out.farms = farms.map((f) => {
    const inIt = Math.abs(p.x - 0.5 - f.x) <= f.r + 0.6 && Math.abs(p.z - 0.5 - f.z) <= f.r + 0.6;
    const bare = away2(f) < 60 ? bareCells(f).length : 0;
    return `horta x ${f.x - f.r}..${f.x + f.r}, z ${f.z - f.r}..${f.z + f.r}, chão y ${f.y}, ${f.way ? `entrada pelo vão na cerca em ${f.x + f.way[0]},${f.z + f.way[1]}` : 'ainda sem entrada'}; ${inIt ? 'você está DENTRO' : `a ${Math.round(away2(f))} blocos`}${f.done === false ? '; inacabada: build_farm' : ''}${bare ? `; ${bare} canteiros sem planta` : ''}`;
  });
  if (dim === 'overworld' && mine.houses.length > 1) out.houses = mine.houses.map((k, i) => `casa ${i + 1}${i ? '' : ' (a principal)'} x ${k.x}..${k.x + k.size - 1}, z ${k.z}..${k.z + k.size - 1}, chão y ${k.y}${k.roofed ? '' : ', em obra'}, a ${Math.round(away2({ x: k.x + (k.size >> 1), z: k.z + (k.size >> 1) }))} blocos`);
  const m = mine.pit;
  if (m && m.dimension === dim) out.mine = `entrada ${m.x},${m.y},${m.z}${m.bottom ? `, fundo y ${m.bottom.y}, ${m.n} galerias (caminho com mine_map)` : ', ainda não cavada'}${mine.mines?.length ? `. Em uso: ${mineName()}. Outras: ${minesKnown().filter((k) => !k.in_use).map((k) => `${k.name} em ${k.entrance}`).join('; ')}` : ''}`;
  const fun = pastimeDue();
  if (fun) out.activity_today = fun;
  const junk = rubbishDue();
  if (junk) out.rubbish = junk;
  const ch = chestLines();
  if (ch.length) out.my_chests = ch;
  const [f1, f2] = [onHer(), stored()];
  out.food_stock = `${f1} com você, ${f2} nos baús${f1 < 8 ? ': pouca com você, get_food' : f1 + f2 < 64 ? ': junte mais (meta: 64 no total)' : ''}`;
  if (mine.day) out.daily_checklist = { ...mine.day.done, ...(mine.day.n === bot.time.day && !Object.keys(DAILY).some((t) => !mine.day.done[t]) ? {} : { falta: mine.day.n === bot.time.day ? Object.keys(DAILY).filter((t) => !mine.day.done[t]).join(', ') : 'dia novo' }) };
  if (mine.horse) out.horse = `${mine.horse.kind} seu em ${mine.horse.x},${mine.horse.y},${mine.horse.z}, ${mine.horse.saddled ? 'selado' : 'sem sela'}, ${mine.horse.tied ? 'amarrado na cerca' : 'solto: amarre'}`;
  if (mine.traders?.length) out.traders = mine.traders.slice(-5).map((t) => `${t.job} em ${t.x},${t.y},${t.z}: ${t.offers.filter((o) => o.left).slice(0, 5).map((o) => `${Object.entries(o.gives).map(([k, n]) => `${n} ${k}`).join(' + ')} por ${o.gets}`).join('; ')}`);
  if (mine.graves.length) out.graves = `${mine.graves.length} lápides suas: você busca sozinha`;
  return out;
}

// ---- her chests: where each one is and what was in it the last time it was open; looked into before making anything ----
const CHEST = /^(trapped_)?chest$|^barrel$/;

// The two halves of a double chest answer as one place.
function chestSpot(p) {
  const b = bot.blockAt(p);
  const pr = b && /chest$/.test(b.name) ? b.getProperties() : {};
  if (!pr.type || pr.type === 'single') return p;
  const [fx, fz] = FACING[pr.facing];
  const [dx, dz] = pr.type === 'left' ? [-fz, fx] : [fz, -fx];
  return dx + dz > 0 ? p : p.offset(dx, 0, dz);
}

function noteChest(p, box) {
  const items = {};
  for (const i of box.containerItems()) items[idOf(i)] = (items[idOf(i)] || 0) + i.count;
  mine.chests[spot(chestSpot(p))] = { items, free: box.inventoryStart - box.containerItems().length, seen: Date.now() };
  save();
  return items;
}

// Hers: what she put down, and whatever chest stands inside her house. Nearest first.
function myChests(r = 64) {
  const dim = `${plain(bot.game.dimension)}:`;
  const at = bot.entity.position;
  const h = readHouse();
  const spots = Object.entries(mine.placed).filter(([k, n]) => k.startsWith(dim) && CHEST.test(n)).map(([k]) => new Vec3(...k.split(':')[1].split(',').map(Number)));
  if (h) for (let x = h.x1 + 1; x < h.x2; x++) for (let z = h.z1 + 1; z < h.z2; z++) for (let y = h.floor + 1; y < h.roof; y++) { const p = new Vec3(x, y, z); if (CHEST.test(bot.blockAt(p)?.name || '')) spots.push(p); }
  const out = {};
  for (const p of spots) {
    const b = bot.blockAt(p);
    if (b && !CHEST.test(b.name)) { delete mine.chests[spot(p)]; disown(p); continue; }  // gone
    const c = chestSpot(p);
    out[spot(c)] = { p: c, away: c.distanceTo(at), known: mine.chests[spot(c)] };
  }
  for (const k of Object.keys(mine.chests)) if (k.startsWith(dim) && !out[k]) { const p = new Vec3(...k.split(':')[1].split(',').map(Number)); const b = bot.blockAt(p); if (b && !CHEST.test(b.name)) { delete mine.chests[k]; save(); } }
  return Object.values(out).filter((c) => c.away <= r).sort((a, b) => a.away - b.away);
}

const inChests = (name, r) => myChests(r).reduce((n, c) => n + (c.known?.items[name] || 0), 0);

const AWAY = /fora de alcance|no path|decide path|timeout|travei|não saí do lugar/i;  // one she cannot get to never stops the work: the next one
async function openChest(p, me, fn) {
  if (p.distanceTo(bot.entity.position) > 7) await travel(p.x, p.y, p.z, me).catch(() => check(me));  // close by first: the search for a clear view is slow over a distance
  await near(p);
  const box = await bot.openContainer(bot.blockAt(p));
  try { return await fn(box); } finally { noteChest(p, box); box.close(); await sleep(200); }
}

// Takes from her chests until she carries `need` (name -> how many in all), as far as they have it. Also reads the ones never opened.
async function bring(need, me, r = 64) {
  const got = {};
  if (bot.game.gameMode === 'creative') return got;
  const lack = () => Object.entries(need).map(([n, k]) => [n, k - count(n)]).filter(([, k]) => k > 0);
  if (!lack().length) return got;
  if (lack().some(([n]) => bundled()[n])) { await emptyBundles(me); if (!lack().length) return got; }
  for (const c of myChests(r)) {
    check(me);
    const want = lack();
    if (!want.length || !bot.inventory.emptySlotCount()) break;
    if (c.known && !want.some(([n]) => c.known.items[n]) && Date.now() - c.known.seen < 20 * 60000) continue;
    if (c.known && !want.some(([n]) => c.known.items[n]) && c.away > 24) continue;
    await openChest(c.p, me, async (box) => {
      for (const [name, n] of want) {
        const there = box.containerItems().filter((i) => idOf(i) === name);
        const k = Math.min(n, there.reduce((s, i) => s + i.count, 0));
        if (!k) continue;
        const had = slotsOf(box).filter((i) => i && idOf(i) === name).reduce((s, i) => s + i.count, 0);
        if (there[0].name === name) await box.withdraw(there[0].type, null, k); else for (let i = 0, left_ = k; i < there.length && left_ > 0; left_ -= there[i++].count) await click(there[i].slot, 0, 1);
        const now = slotsOf(box).filter((i) => i && idOf(i) === name).reduce((s, i) => s + i.count, 0);
        if (now > had) got[name] = (got[name] || 0) + now - had;
      }
    }).catch((e) => { check(me); if (!AWAY.test(e.message) && !/cheio|full/i.test(e.message)) throw e; if (AWAY.test(e.message) && !c.known) { mine.chests[spot(c.p)] = { items: {}, seen: Date.now() }; } });
  }
  return got;
}

// The best tool or piece of each kind that beats the one she has, from her chests.
async function bringGear(kinds, me, r = 64) {
  const got = [];
  const rank = (name) => TIERS.indexOf(name.split('_')[0]);
  const fits_ = (name, kind) => (kind === 'shield' ? name === 'shield' : name.endsWith(`_${kind}`) && rank(name) >= 0);
  const wants = (kind, name, left_ = 99) => { const it = bestOf(kind); return fits_(name, kind) && left_ >= 12 && (!it || wornOut(it) || (kind !== 'shield' && rank(name) > tierOf(it))); };
  for (const c of myChests(r)) {
    check(me);
    if (!bot.inventory.emptySlotCount()) break;
    if (c.known && !kinds.some((k) => Object.keys(c.known.items).some((n) => wants(k, n)))) continue;
    await openChest(c.p, me, async (box) => {
      for (const kind of kinds) {
        const it = box.containerItems().filter((i) => idOf(i) === i.name && wants(kind, i.name, lasts(i))).sort((a, b) => tierOf(b) - tierOf(a) || lasts(b) - lasts(a))[0];
        if (it) { await click(it.slot, 0, 1); got.push(it.name); }
      }
    }).catch((e) => { check(me); if (!AWAY.test(e.message)) throw e; });
  }
  return got;
}

const floorNote = (p) => { const h = readHouse(); const s = h ? floorAt(h, p) : undefined; return s === undefined ? {} : { floor: s }; };

function chestLines(most = 14) {
  return myChests(400).map((c) => {
    const items = Object.entries(c.known?.items || {}).sort((a, b) => b[1] - a[1]);
    return `${key(c.p)}${whereIn(c.p) === 'casa' ? ` (em casa, andar ${floorNote(c.p).floor ?? 1})` : ''}: ${c.known ? `${items.slice(0, most).map(([n, k]) => `${k} ${n}`).join(', ') || 'vazio'}${items.length > most ? ` e mais ${items.length - most} tipos (veja com chests)` : ''}; ${c.known.free} livres` : 'nunca aberto'}`;
  });
}

// ---- food: when hungry with nothing to eat she gets some by herself; and a stock to work from ----
const edible = (i) => !!bot.registry.foodsByName[i.name] && idOf(i) === i.name && !BAD_FOOD.has(i.name) && !/golden/.test(i.name);
const RAW = { beef: 1, porkchop: 1, mutton: 1, chicken: 1, rabbit: 1, cod: 1, salmon: 1, potato: 1 };
const onHer = () => bot.inventory.items().filter(edible).reduce((n, i) => n + i.count, 0);
const foodIn = (items) => Object.entries(items).filter(([n]) => bot.registry.foodsByName[n] && !BAD_FOOD.has(n) && !/golden/.test(n));
const stored = () => myChests(400).flatMap((c) => foodIn(c.known?.items || {})).reduce((n, [, k]) => n + k, 0);

async function bakeBread(me) {
  const n = Math.min(32, Math.floor(count('wheat') / 3));
  if (n) await ops.craft({ item: 'bread', count: n }, me).catch(() => check(me));
  return n;
}

// Chest, then the field, then animals, until she carries `want`; what is raw gets cooked when there is a furnace and fuel.
async function getFood(want, me) {
  const did = [];
  const from = onHer();
  const enough_ = () => onHer() >= want || (homebound() && bot.food > 6);
  me.progress = 'comida: baú';
  for (const c of myChests(200)) {
    if (enough_()) break;
    const best = foodIn(c.known?.items || {}).sort((a, b) => bot.registry.foodsByName[b[0]].foodPoints - bot.registry.foodsByName[a[0]].foodPoints)[0];
    if (!best) continue;
    const got = await bring({ [best[0]]: count(best[0]) + want - onHer() }, me, 200);
    if (Object.keys(got).length) did.push(`baú: ${JSON.stringify(got)}`);
  }
  if (!enough_()) {
    me.progress = 'comida: horta';
    const f = farmsHere().sort((a, b) => away2(a) - away2(b))[0];
    if (f && away2(f) > 16) await travel(f.x + f.r + 2, f.y + 1, f.z, me).catch(() => check(me));
    const r = await ops.harvest({}, me);
    if (r.harvested) did.push(`horta: colhi ${r.harvested}`); else did.push(`horta: ${r.note}`);
    await bring({ wheat: Math.min(count('wheat') + inChests('wheat', 64), 96) }, me).catch(() => check(me));
    const n = await bakeBread(me);
    if (n) did.push(`${n} pães`);
  }
  if (!enough_()) {
    me.progress = 'comida: caça';
    const r = await ops.hunt({ count: clamp(Math.ceil((want - onHer()) / 2), 1, 6, 3) }, me).catch((e) => { check(me); return { got: 0 }; });
    let hunted = r.got;
    // None around: a walk, another way each time, and a look there.
    for (let i = 0, way = Math.random() * 6.28; i < 3 && !hunted && !night(); i++, way += 2.1) {
      const at = bot.entity.position;
      me.progress = 'comida: procurando animais mais longe';
      await travel(at.x + Math.cos(way) * 60, null, at.z + Math.sin(way) * 60, me).catch(() => check(me));
      hunted = (await ops.hunt({ count: 4 }, me).catch(() => { check(me); return { got: 0 }; })).got;
    }
    did.push(`caça: ${hunted}`);
  }
  if (!onHer() && bot.food <= 6 && inChests('rotten_flesh', 64)) { await bring({ rotten_flesh: 5 }, me).catch(() => check(me)); await eat('rotten_flesh').then(() => did.push('comi carne podre, não tinha outra coisa'), () => {}); }
  const raw = Object.keys(RAW).filter((n) => n !== 'potato' && count(n));
  const fire = bot.findBlock({ matching: ['furnace', 'smoker'].map((n) => bot.registry.blocksByName[n].id), maxDistance: 48 });
  if (raw.length && fire && bot.food > 8) for (const n of raw) {
    const fuel = ['coal', 'charcoal'].find((k) => count(k)) || planks();
    if (!fuel) break;
    me.progress = 'comida: assando';
    await ops.smelt({ ...short(fire.position), item: n, fuel, count: Math.min(count(n), 12) }, me).catch(() => check(me));
  }
  if (bot.food < 18 && onHer()) await eat().catch(() => {});
  return { food_items: onHer(), before: from, in_chests: stored(), did, hunger: bot.food, ...(onHer() ? {} : { problem: 'não achei comida: procure animais em outro lugar, ou faça mais horta com build_farm' }) };
}

let foodAt = 0;
setInterval(() => {
  if (!ready || !bot.health || bot.game.gameMode !== 'survival' || bot.food > 12 || bot.isSleeping || caring || foe() || dodging || onHer() || Date.now() < foodAt) return;
  if (job && !job.done && /^(lápide|dormir|lutar|comida|caçar|colher)$/.test(job.name)) return;
  if (bot.inventory.emptySlotCount() < 1) return;
  foodAt = Date.now() + 5 * 60000;
  send({ event: 'auto', name: 'comida' });
  run('comida', (me) => getFood(8, me), null, 8 * 60 * 1000, 'parei para buscar comida', true).then((r) => { if (!r.running) send({ event: 'job', name: 'comida', result: r }); }, (e) => send({ event: 'job', name: 'comida', result: { ok: false, error: e.message } }));
}, 3000);

// ---- doors: the pathfinder takes them for walls. Here they are a way through, opened ahead of her and closed behind ----
const isDoor = (b) => !!b && /_door$/.test(b.name) && b.name !== 'iron_door';
let route = [];
let opened = [];
let atDoor = false;
// Down a ladder: in the middle of it with nothing pressed she slides; pushing against it, as the library does, climbs.
function downLadders(me) {
  let path = [];
  me.on('path_update', (r) => { path = r.path || []; });
  me.on('physicsTick', () => {
    const n = path[0];
    const at = me.entity.position;
    if (!n || !me.pathfinder.goal || Math.floor(n.x) !== Math.floor(at.x) || Math.floor(n.z) !== Math.floor(at.z) || n.y > at.y - 0.05) return;
    if (me.blockAt(new Vec3(Math.floor(n.x), Math.floor(n.y), Math.floor(n.z)))?.name !== 'ladder') return;
    me.setControlState('jump', false);
    me.setControlState('sprint', false);
    if (Math.hypot(Math.floor(at.x) + 0.5 - at.x, Math.floor(at.z) + 0.5 - at.z) < 0.15) me.setControlState('forward', false);
    // On top of a rung she stands on its thin edge and never falls in: to the middle, where she clears it, and the one in front if that hangs on the other wall.
    const rung = me.entity.onGround && me.blockAt(at.floored().offset(0, -1, 0));
    const f = rung && rung.name === 'ladder' && Math.abs(at.y - Math.round(at.y)) < 0.01 && FACING[rung.getProperties().facing];
    if (!f) return;
    const to = [Math.floor(at.x) + 0.5 + f[0] * 0.005, Math.floor(at.z) + 0.5 + f[1] * 0.005];
    at.x += Math.max(-0.1, Math.min(0.1, to[0] - at.x));
    at.z += Math.max(-0.1, Math.min(0.1, to[1] - at.z));
  });
}

function throughDoors(me, moves) {
  const get = moves.getBlock.bind(moves);
  moves.getBlock = (pos, dx, dy, dz) => {
    const b = get(pos, dx, dy, dz);
    if (isDoor(b)) { b.safe = true; b.physical = false; b.openable = false; b.height = pos.y + dy; }
    return b;
  };
  const slant = moves.getMoveDiagonal.bind(moves);
  moves.getMoveDiagonal = (node, dir, next) => { if (![[0, 0], [dir.x, dir.z], [dir.x, 0], [0, dir.z]].some(([x, z]) => isDoor(me.blockAt(new Vec3(node.x + x, node.y, node.z + z))))) slant(node, dir, next); };
  me.on('path_update', (r) => {  // it would aim at the top of the door: aim at the middle of the opening
    for (const n of r.path || []) {
      const b = me.blockAt(new Vec3(Math.floor(n.x), Math.floor(n.y), Math.floor(n.z)));
      if (b?.name === 'ladder') { n.x = b.position.x + 0.5; n.z = b.position.z + 0.5; n.y = b.position.y; }  // the same with a ladder: it aimed at the thin top of it, off to one side
      if (isDoor(b)) { n.x = b.position.x + 0.5; n.z = b.position.z + 0.5; n.y = b.position.y - (b.getProperties().half === 'upper' ? 1 : 0); }
    }
  });
  me.on('path_update', (r) => { route = (r.path || []).map((n) => new Vec3(Math.floor(n.x), Math.floor(n.y), Math.floor(n.z))); });
}

setInterval(async () => {
  if (!ready || atDoor || dodging || fighting) return;
  const at = bot.entity.position;
  const away = (p) => Math.hypot(p.x + 0.5 - at.x, p.z + 0.5 - at.z);
  const isOpen = (b) => b.getProperties().open === true || b.getProperties().open === 'true';
  const use = async (b) => { atDoor = true; try { if (/book/.test(bot.heldItem?.name || '')) bareHand(); await bot.activateBlock(b); await sleep(250); } catch (e) { /* next time */ } finally { atDoor = false; } };
  // Her own cell too: a door shut on her in the doorway is not on the way ahead, and still holds her.
  const next = bot.pathfinder.goal ? [at.floored(), ...route].find((p) => away(p) < 2.2 && Math.abs(p.y - at.y) < 1.5 && isDoor(bot.blockAt(p))) : null;
  if (next && !isOpen(bot.blockAt(next))) { await use(bot.blockAt(next)); if (!opened.some((p) => p.equals(next))) opened.push(next); return; }
  const mineOpen = myDoors().filter((p) => away(p) < 4 && isOpen(bot.blockAt(p)));
  for (const p of [...opened, ...mineOpen]) {
    const b = bot.blockAt(p);
    if (!isDoor(b) || !isOpen(b) || away(p) > 6) { opened = opened.filter((q) => !q.equals(p)); continue; }
    if (away(p) < 1.3 || away(p) > 4 || (next && next.equals(p))) continue;
    if (bot.pathfinder.goal && route.some((q) => q.equals(p)) && route.findIndex((q) => q.equals(p)) > route.reduce((best, q, i) => (away(q) < away(route[best]) ? i : best), 0)) continue;  // still ahead
    opened = opened.filter((q) => !q.equals(p));
    await use(b);
    return;
  }
}, 150);

// ---- creepers: seen in time, whatever she is doing, and never waited for ----
let dodging = null;
const sees = (e) => { const eye = bot.entity.position.offset(0, 1.62, 0); return [0.3, 1.4].some((y) => { const to = e.position.offset(0, y, 0); return !bot.world.raycast(eye, to.minus(eye).normalize(), eye.distanceTo(to)); }); };
const creeperNear = (r) => bot.nearestEntity((e) => e.name === 'creeper' && e.position.distanceTo(bot.entity.position) < r && Math.abs(e.position.y - bot.entity.position.y) < 5 && sees(e));

// The best heading away from it that has ground to run on. `high`: uphill if there is a choice, so that it has to climb to her.
function wayOut(from, high) {
  let best = null;
  const at = bot.entity.position;
  const base = Math.atan2(at.z - from.z, at.x - from.x);
  for (const turn of [0, 0.5, -0.5, 1, -1, 1.5, -1.5]) {
    const [ux, uz] = [Math.cos(base + turn), Math.sin(base + turn)];
    let y = Math.floor(at.y + 0.01);
    let ok = true;
    for (let d = 1; d <= 4 && ok; d++) {
      const p = (k) => bot.blockAt(new Vec3(Math.floor(at.x + ux * d), y + k, Math.floor(at.z + uz * d)));
      if (solid(p(0))) y++;
      else if (!solid(p(-1))) y--;
      ok = !solid(p(0)) && !solid(p(1)) && solid(p(-1)) && !/lava|water|fire|magma|cactus/.test(`${p(0)?.name} ${p(-1)?.name}`);
    }
    if (!ok) continue;
    if (!high) return [ux, uz];
    const score = Math.min(y - Math.floor(at.y + 0.01), 3) - Math.abs(turn) * 0.5;
    if (!best || score > best.score) best = { score, way: [ux, uz] };
  }
  return best && best.way;
}

// Hit and run: armed, she lets it come, hits it just before it is near enough to light and backs off, uphill if she can, until the next blow is ready. Whatever her health: one she only runs from follows her for ever.
// Once lit it goes off unless she gets 7 blocks away, so then she runs, or takes it on the shield if there is no way out.
const lit = (c) => Number(c.metadata?.[16]) === 1;
const ignored = (c) => Date.now() - c.metAt > 9000 && c.position.distanceTo(bot.entity.position) > 4.5;  // it cannot get to her: the work goes on
async function dodge(first) {
  const me = bot;
  me.pathfinder.setGoal(null);
  try { me.stopDigging(); } catch (e) { /* was not digging */ }
  me.deactivateItem();
  const until = Date.now() + 14000;
  const armed = me.inventory.items().filter((i) => /_(sword|axe)$/.test(i.name)).sort((a, b) => tierOf(b) - tierOf(a) || Number(/_sword$/.test(b.name)) - Number(/_sword$/.test(a.name)))[0];
  let hit = 0;
  let calm = 0;
  try {
    if (armed) await me.equip(armed, 'hand').catch(() => {});
    const spare = me.inventory.items().find((i) => i.name === 'shield');
    if (spare && me.inventory.slots[45]?.name !== 'shield') await me.equip(spare, 'off-hand').catch(() => {});
    for (let c = first; bot === me && ready && Date.now() < until; c = creeperNear(10)) {
      if (!c || !c.isValid) { if (++calm > 3) return; await sleep(100); continue; }
      calm = 0;
      const d = c.position.distanceTo(me.entity.position);
      if (d > 9 || ignored(c)) return;
      const out = wayOut(c.position, !lit(c));
      const ready_ = Date.now() - hit > 650;
      if (armed && ready_ && d < 3.4 && (!lit(c) || !out || lifeOf(c) <= 5)) {
        me.clearControlStates();
        me.deactivateItem();
        await me.lookAt(c.position.offset(0, 1.2, 0), true);
        me.attack(c);
        hit = Date.now();
        continue;
      }
      if (armed && ready_ && d >= 3.4 && !lit(c)) { me.clearControlStates(); await me.lookAt(c.position.offset(0, 1.2, 0), true); await sleep(60); continue; }  // let it come to the blade
      if (!out && lit(c) && me.inventory.slots[45]?.name === 'shield') { await me.lookAt(c.position.offset(0, 1.2, 0), true); me.activateItem(true); await sleep(60); continue; }
      if (!out) { if (d < 3.4 && ready_) { await me.lookAt(c.position.offset(0, 1.2, 0), true); me.attack(c); hit = Date.now(); } await sleep(60); continue; }
      await me.look(Math.atan2(-out[0], -out[1]), 0, true);
      me.setControlState('forward', true);
      me.setControlState('sprint', true);
      const [ahead] = [me.blockAt(me.entity.position.offset(out[0], 0.1, out[1]))];
      me.setControlState('jump', solid(ahead));
      await sleep(80);
    }
  } finally { if (bot === me) { me.clearControlStates(); me.deactivateItem(); } }
}

setInterval(() => {
  if (!ready || dodging || !bot.health || bot.isSleeping || bot.vehicle || wet(bot.entity.position) || bot.game.gameMode === 'creative') return;
  const c = creeperNear(6.5);
  if (!c) return;
  if (!c.metAt || Date.now() - c.metAt > 60000) c.metAt = Date.now();
  if (ignored(c)) return;
  dodging = dodge(c).catch(() => {}).finally(() => { dodging = null; });
}, 120);

// Whatever she is doing: a mob that is on her or shooting at her for most of a second gets hit back, and the work waits as it does for a creeper.
let guarding = false;
let threatened = 0;
setInterval(() => {
  if (!ready || dodging || fighting || caring || !bot.health || bot.isSleeping || bot.vehicle || bot.currentWindow || wet(bot.entity.position) || bot.game.gameMode !== 'survival') { threatened = 0; return; }
  const e = foe();
  if (!e || !(sees(e) || hitHer(e))) { threatened = 0; return; }  // the other side of a wall is no reason to stop
  threatened = threatened || Date.now();
  if (Date.now() - threatened < 600) return;
  threatened = 0;
  guarding = true;
  try { bot.stopDigging(); } catch (x) { /* was not digging */ }
  dodging = strike(e, 12000, null, true).catch(() => {}).finally(() => { guarding = false; dodging = null; });
}, 200);

// Where one of her places ends: a house includes its walls and a farm its fence. `m` more blocks around it, whatever the height.
// The other player's places (x1,z1,x2,z2;...): never built on nor harvested.
let NEIGHBOR = (process.env.NEIGHBOR || '').split(';').filter(Boolean).map((b) => b.split(',').map(Number));
const nextDoor = (p, m = 0) => plain(bot.game.dimension) === 'overworld' && NEIGHBOR.some(([x1, z1, x2, z2]) => p.x >= x1 - m && p.x <= x2 + m && p.z >= z1 - m && p.z <= z2 + m);
function footprint(p, m = 0, h = readHouse(p)) {
  if (nextDoor(p, m)) return 'vizinha';
  if (h && p.x >= h.x1 - m && p.x <= h.x2 + m && p.z >= h.z1 - m && p.z <= h.z2 + m && p.y >= h.floor - 3 && p.y <= h.roof + 4) return 'casa';
  const g = mine.gate;
  if (g && plain(bot.game.dimension) === 'overworld' && p.x >= g.x - m && p.x <= g.x + 3 + m && p.z >= g.z - m && p.z <= g.z + m && p.y >= g.y && p.y <= g.y + 5) return 'portal';
  if (inAnnex(p, m)) return 'casa';
  if (mine.houses.some((k) => k.size && p.x >= k.x - m && p.x < k.x + k.size + m && p.z >= k.z - m && p.z < k.z + k.size + m && p.y >= k.y - 3 && p.y <= k.y + 24) && plain(bot.game.dimension) === 'overworld' && !h) return 'casa';
  return farmsHere().some((f) => inFarm(p, f, m) && Math.abs(p.y - f.y) < 4) ? 'horta' : '';
}
const whereIn = (p) => { const h = readHouse(p); return h && (p.y < h.floor || p.y > h.roof) ? footprint(p, 0, null) : footprint(p, 0, h); };

// ---- scripts: QuickJS inside WebAssembly, so the code sees no Node, files, network or process ----
// All it can reach is player.<action>, the same checked actions as the tools, one at a time.
const SCRIPT_OPS = ['status', 'nearby', 'inventory', 'find_block', 'look_around', 'block_at', 'go_to', 'come_to', 'look_at',
  'build', 'build_plan', 'tidy_chests', 'clean_yard', 'remodel', 'add_door', 'dig', 'collect', 'pick_up', 'fight', 'craft', 'equip', 'give', 'eat', 'hunt', 'chest', 'smelt', 'plant', 'harvest', 'use_block', 'use_item', 'water', 'kit', 'gear', 'throw_away', 'mini_block', 'bundle', 'build_path', 'trade', 'decorate', 'horse', 'rail_tunnel', 'nether_portal', 'nether_trip', 'rail', 'models', 'water_well', 'view', 'find_flat', 'mark_place', 'stairs_down', 'climb_out', 'home', 'tunnel', 'store', 'house', 'repair_house', 'furnish', 'build_house', 'build_farm', 'mine_trip', 'chests', 'get_food', 'mine_map'];

async function runScript(src, me) {
  const vm = await newAsyncContext();
  const logs = [];
  let slice = Date.now();
  try {
    vm.runtime.setMemoryLimit(32 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    vm.runtime.setInterruptHandler(() => me.cancelled || Date.now() - slice > SCRIPT_CPU);
    const host = vm.newAsyncifiedFunction('__host', async (opH, argsH) => {
      const op = vm.getString(opH);
      let out;
      try {
        const args = JSON.parse(vm.getString(argsH)) || {};
        await sleep(20);  // the game and the stop order run between two actions
        check(me);
        if (op === 'sleep') { await sleep(clamp(args.ms, 0, 10000, 0)); out = {}; }
        else if (op === 'log') { logs.push(String(args.text).slice(0, 200)); if (logs.length > 10) logs.shift(); me.progress = logs[logs.length - 1]; out = {}; }
        else if (SCRIPT_OPS.includes(op)) { stayIn(op, args); out = await ops[op](args, me); }
        else throw new Error('não existe');
        out = { ok: true, ...out };
      } catch (e) { out = { ok: false, error: String((e && e.message) || e).slice(0, 300), stop: me.cancelled || !ready || Date.now() - me.started > me.limit }; }
      slice = Date.now();
      return vm.newString(JSON.stringify(out));
    });
    vm.setProp(vm.global, '__host', host);
    host.dispose();
    const prelude = `const player = {}; { const h = __host; delete globalThis.__host;
      const call = (op, args) => { const r = JSON.parse(h(op, JSON.stringify(args || {}))); if (r.stop) { player.stopped = r.error; for (;;) {} } return r; };
      for (const op of ${JSON.stringify(SCRIPT_OPS)}) player[op] = (args) => call(op, args);
      player.sleep = (ms) => { call('sleep', { ms }); }; player.log = (text) => { call('log', { text: String(text) }); }; Object.assign(globalThis, player); }`;
    vm.unwrapResult(vm.evalCode(prelude)).dispose();
    slice = Date.now();
    const result = await vm.evalCodeAsync(`JSON.stringify((() => {\n${src}\n})()) ?? 'null'`, 'script.js');
    if (result.error) {
      const e = vm.dump(result.error);
      result.error.dispose();
      check(me);
      const text = `${(e && e.name) || ''}: ${(e && e.message) || e}`;
      throw new Error((/interrupted/.test(text) ? 'o script calculou tempo demais sem agir' : text).slice(0, 300) + (logs.length ? ` | log: ${logs.join(' / ')}` : ''));
    }
    const value = vm.getString(result.value);
    result.value.dispose();
    return { returned: value.slice(0, 1200), log: logs };
  } finally {
    try { vm.dispose(); } catch (e) { /* a stopped script can leave handles behind */ }
  }
}

// ---- her tools and armor: what she has, and the best she can make with what she carries ----
const TIERS = ['leather', 'wooden', 'golden', 'chainmail', 'stone', 'copper', 'iron', 'diamond', 'netherite'];
const STUFF = { stone: 'cobblestone', copper: 'copper_ingot', iron: 'iron_ingot', diamond: 'diamond', leather: 'leather' };
const COST = { pickaxe: 3, sword: 2, axe: 3, shovel: 1, hoe: 2 };
const ARMOR = { chestplate: 8, leggings: 7, helmet: 5, boots: 4 };
const WORN = { helmet: 5, chestplate: 6, leggings: 7, boots: 8 };
const PLAIN = new Set(['shovel', 'hoe']);  // stone is enough for these: iron and diamond go to what matters
const planks = () => bot.inventory.items().filter((i) => /_planks$/.test(i.name)).sort((a, b) => count(b.name) - count(a.name))[0]?.name;
const lasts = (i) => (i.maxDurability ? i.maxDurability - (i.durabilityUsed || 0) : 1);
const tierOf = (i) => TIERS.indexOf(i.name.split('_')[0]);
const held = (kind) => [...bot.inventory.items(), bot.inventory.slots[WORN[kind]], kind === 'shield' ? bot.inventory.slots[45] : null].filter(Boolean);
const bestOf = (kind) => held(kind).filter((i) => (kind === 'shield' ? i.name === 'shield' : i.name.endsWith(`_${kind}`) && tierOf(i) >= 0)).sort((a, b) => tierOf(b) - tierOf(a) || lasts(b) - lasts(a))[0];
const woodLeft = () => bot.inventory.items().reduce((n, i) => n + (/_planks$/.test(i.name) ? i.count : /_(log|stem)$/.test(i.name) ? i.count * 4 : 0), 0);
function canMake(kind) {
  if (kind === 'shield') return count('copper_ingot') + count('iron_ingot') >= 1 && woodLeft() >= 6 ? 'iron' : null;
  if (ARMOR[kind]) return ['diamond', 'iron', 'copper', 'leather'].find((t) => bot.registry.itemsByName[`${t}_${kind}`] && count(STUFF[t]) >= ARMOR[kind]) || null;
  const sticks = count('stick') >= 2;
  const bare = Object.keys(ARMOR).some((k) => !bestOf(k));  // copper dresses her first: it mines no more than stone does
  return ['diamond', 'iron', 'copper', 'stone', 'wooden'].find((t) => !(PLAIN.has(kind) && /diamond|iron|copper/.test(t)) && !(t === 'copper' && (bare || !bot.registry.itemsByName.copper_pickaxe))
    && (t === 'wooden' ? woodLeft() >= COST[kind] + (sticks ? 0 : 2) : count(STUFF[t]) >= COST[kind] && (sticks || woodLeft() >= 2))) || null;
}
const wornOut = (i) => lasts(i) < 12;
// The tier worth making now for a kind, null when what she has is as good.
// This server's own recipe: the shield with a copper ingot, which leaves the iron for the rest.
const IN_COPPER = {  // item -> its grid, how many come out, and the iron it would take
  bucket: { grid: ['C.C', '.C.'], makes: 1, iron: 3 },
  rail: { grid: ['C.C', 'CSC', 'C.C'], makes: 16, iron: 6 },
};
async function inCopper(name, n, me) {
  if (!HAS('copper_recipes')) return 0;
  const { grid, makes } = IN_COPPER[name];
  const all = grid.join('');
  const [each, sticks] = [all.split('C').length - 1, all.split('S').length - 1];
  let lots = Math.ceil(n / makes);
  await bring({ copper_ingot: each * lots, ...(sticks ? { stick: sticks * lots } : {}) }, me);
  if (sticks && count('stick') < sticks * lots) await ops.craft({ item: 'stick', count: sticks * lots }, me);
  if (count('copper_ingot') < each) return 0;
  const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 }) || await bench(me);
  await near(table.position);
  const of = { C: { id: bot.registry.itemsByName.copper_ingot.id }, S: { id: bot.registry.itemsByName.stick.id }, '.': { id: -1 } };
  const inShape = grid.map((row) => [...row].map((c) => of[c]));
  const had = count(name);
  await bot._syncWindow(bot.inventory);
  await bot.activateBlock(table);
  for (let i = 0; i < 30 && !bot.currentWindow; i++) await sleep(100);
  if (!bot.currentWindow) throw new Error('a crafting table não abriu');
  try { for (; lots > 0 && slotsOf(bot.currentWindow).filter((i) => i && i.name === 'copper_ingot').reduce((s, i) => s + i.count, 0) >= each; lots--) { check(me); await craftOnce({ inShape }, bot.currentWindow, 3); } } finally { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); await bot._syncWindow(bot.inventory); }
  return count(name) - had;
}
async function copperShield(me) {
  const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 }) || await bench(me);
  await near(table.position);
  const wood = bot.registry.itemsByName[planks()].id;
  if (count(planks()) < 6) throw new Error('faltam 6 tábuas de um tipo só');
  const [W, C, o_] = [{ id: wood }, { id: bot.registry.itemsByName.copper_ingot.id }, { id: -1 }];
  await bot._syncWindow(bot.inventory);
  await bot.activateBlock(table);
  for (let i = 0; i < 30 && !bot.currentWindow; i++) await sleep(100);
  if (!bot.currentWindow) throw new Error('a crafting table não abriu');
  try { await craftOnce({ inShape: [[W, C, W], [W, W, W], [o_, W, o_]] }, bot.currentWindow, 3); } finally { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); await bot._syncWindow(bot.inventory); }
  if (!count('shield')) throw new Error('o escudo de cobre não saiu');
}

function better(kind) {
  const it = bestOf(kind);
  const could = canMake(kind);
  if (!could) return null;
  return !it || wornOut(it) || (kind !== 'shield' && TIERS.indexOf(could) > tierOf(it)) ? could : null;
}

function gearNow() {
  const out = {};
  for (const kind of [...Object.keys(COST), ...Object.keys(ARMOR), 'shield']) {
    const it = bestOf(kind);
    out[kind] = it ? `${kind === 'shield' ? 'tem' : it.name.split('_')[0]} (${lasts(it)} usos)` : 'não tem';
    const could = better(kind);
    if (could) out[kind] += `, dá para fazer de ${could}`;
  }
  const raw = ['raw_iron', 'raw_gold', 'raw_copper'].filter((n) => count(n)).map((n) => `${count(n)} ${n}`);
  if (raw.length) out.to_smelt = `${raw.join(', ')}: asse com smelt`;
  return out;
}

// A crafting table close by: the one there, or hers, made and put down.
async function bench(me) {
  const find = () => bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 });
  if (find()) return find();
  if (!count('crafting_table')) {
    if (woodLeft() < 4) return null;
    if (count(planks() || '') < 4) {
      const log = bot.inventory.items().find((i) => /_(log|stem)$/.test(i.name));
      if (!log) return null;
      await ops.craft({ item: log.name.replace(/^stripped_/, '').replace(/_(log|stem)$/, '_planks'), count: 4 }, me);
    }
    await ops.craft({ item: 'crafting_table', count: 1 }, me);
  }
  const at = bot.entity.position.floored();
  const p = SIDEWAYS.flatMap((d) => [at.plus(d), at.plus(d.scaled(2))]).find((q) => empty(bot.blockAt(q)) && !wet(q) && !empty(bot.blockAt(q.offset(0, -1, 0))));
  if (!p || !(await place('crafting_table', p))) throw new Error('sem lugar para a crafting table aqui');
  await sleep(200);
  return find();
}

// Puts on the best armor she carries.
async function dress() {
  const on = [];
  for (const [kind, slot] of Object.entries({ helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' })) {
    const it = (kind === 'boots' && inNether() && held('boots').find((i) => i.name === 'golden_boots')) || bestOf(kind);  // gold on her, for the piglins
    if (it && it.slot !== WORN[kind]) { await bot.equip(it, slot).catch(() => {}); on.push(it.name); }
  }
  if (count('shield') && bot.inventory.slots[45]?.name !== 'shield') { await bot.equip(itemNamed('shield'), 'off-hand').catch(() => {}); on.push('shield'); }
  return on;
}

// ---- mining ----
const isOre = (b) => !!b && (b.name.endsWith('_ore') || b.name === 'ancient_debris');
const risky = (p) => [p, ...FACES.map((f) => p.plus(f))].some((q) => /^(lava|water)$/.test(bot.blockAt(q)?.name || ''));

// The ore touching a spot, and what is joined to it, as long as nothing wet or hot is behind and the pickaxe is good enough.
async function vein(from, me, found) {
  const next = FACES.map((f) => from.plus(f));
  for (let n = 0; next.length && n < 24;) {
    const p = next.shift();
    const b = bot.blockAt(p);
    if (!isOre(b) || !exposed(p) || risky(p)) continue;
    check(me);
    try { await dig(b); } catch (e) { check(me); continue; }
    n++;
    found[b.name] = (found[b.name] || 0) + 1;
    next.push(...FACES.map((f) => p.plus(f)));
  }
}

// Why she should stop digging and go up, if she should.
// The ores in plain sight around her, before she leaves a cave.
// Not at night, not hurt and not far: one ore leads to the next, down to the bottom of the cave.
async function oresAround(me, r = 20) {
  const from = bot.entity.position.clone();
  const found = {};
  const bad = new Set();
  for (let i = 0; i < 30 && !enough() && !night() && bot.health >= 14; i++) {
    check(me);
    const p = bot.findBlocks({ matching: (b) => isOre(b), maxDistance: r, count: 200 }).find((q) => q.distanceTo(from) < 24 && !bad.has(key(q)) && exposed(q) && !risky(q));
    if (!p) break;
    bad.add(key(p));
    me.progress = `minerando o que está à vista ${JSON.stringify(found)}`;
    try { const b = bot.blockAt(p); await dig(b); found[b.name] = (found[b.name] || 0) + 1; await vein(p, me, found); await pickUp(6, me); } catch (e) { check(me); }
  }
  return found;
}

function enough() {
  const pick = bestOf('pickaxe');
  if (!pick || lasts(pick) < 8) return 'picareta no fim';
  if (bot.inventory.emptySlotCount() < 2) return 'inventário cheio';
  if (bot.health < 9) return 'vida baixa';
  if (bot.food < 7) return 'fome';
  return '';
}

// One letter a block, the same letter for the same block in one drawing.
function letters() {
  const by = {};
  const used = {};
  const usual = { grass_block: 'g', dirt: 'd', stone: 's', water: '~', sand: 'a', gravel: 'v', torch: 'i', wall_torch: 'i', white_bed: 'B', crafting_table: 'C', chest: 'H', furnace: 'F', glass: 'V', lava: '!' };
  const kind = (n) => (/_planks$/.test(n) ? 'P' : /_(log|wood)$/.test(n) ? 'T' : /_leaves$/.test(n) ? 'l' : /_door$/.test(n) ? 'D' : /_sapling$/.test(n) ? 'm' : null);
  return {
    of(b) {
      if (!b || b.name.endsWith('air') || /^(short_grass|tall_grass|fern|large_fern)$/.test(b.name)) return ' ';
      if (by[b.name]) return by[b.name];
      const c = [usual[b.name], kind(b.name), ...b.name.toUpperCase().replace(/[^A-Z]/g, ''), ...'ABCDEFGHIJKLMNOPQRSTUVWXYZbcefhjknopqrtuwxyz0123456789#$%&*+='].find((l) => l && !used[l]) || '?';
      used[c] = b.name;
      return (by[b.name] = c);
    },
    legend: () => used,
  };
}

// The kits any player has, with their wait in seconds. She is op, and the server lets an op skip the wait and take the
// hammer kit, which is only the operator's: so the list and the wait are kept here.
const KITS = { tools: 10, guia: 60 };
const kitAt = {};
const HOMES = 3;  // what the server gives a player; as op she would have no limit

// ---- what the connector may ask for ----
const ops = {
  status() {
    const p = bot.entity.position;
    const under = bot.blockAt(p.offset(0, -0.5, 0));
    return {
      ...short(p), dimension: plain(bot.game.dimension), mode: bot.game.gameMode, health: Math.round(bot.health), food: bot.food, ...(headUnder() ? { under_water: true, air: bot.oxygenLevel } : {}),
      time: bot.time.timeOfDay < 12500 ? 'dia' : 'noite', raining: bot.isRaining,
      standing_on: under && under.name, holding: bot.heldItem ? bot.heldItem.name : null,
      doing: job && !job.done ? `${job.name} ${job.progress}`.trim() : (bot.pathfinder.goal ? 'seguindo/andando' : 'nada'),
      free_slots: bot.inventory.emptySlotCount(), ...(bot.inventory.emptySlotCount() < 4 ? { inventory_almost_full: 'guarde as sobras com store, em casa' } : {}),
      gear: gearNow(), ...(below() ? { in_the_mine: 'para sair, climb_out: leva pela entrada, nunca cave para cima' } : inHole() ? { in_a_hole: 'use climb_out' } : {}), ...(mine.places.length ? { my_places: mine.places.map((m) => ({ ...m, away: `${Math.round(Math.hypot(m.x - p.x, m.z - p.z))} blocos a ${direction(p, m)}` })) } : {}),
      homes: mine.homes, home_bed: mine.bed, my_stations: Object.entries(mine.placed).filter(([, n]) => /furnace|smoker|crafting_table/.test(n)).slice(-15).map(([k, n]) => `${n} ${k}`),
      ...myAreas(), dirt_steps_left: mine.scaffold.slice(-20),
      my_machines: Object.entries(mine.machines).slice(-25).map(([k, n]) => `${n} ${k}`),
      players_online: Object.keys(bot.players).filter((n) => n !== NAME).map(plain),
    };
  },
  nearby({ radius }) { return { entities: describeNearby(clamp(radius, 1, 64, 24)) }; },
  inventory() {
    const items = {};
    for (const i of bot.inventory.items()) items[idOf(i)] = (items[idOf(i)] || 0) + i.count;
    const packed = bundled();
    return { items, ...(Object.keys(packed).length ? { in_bundles: packed } : {}), holding: bot.heldItem ? bot.heldItem.name : null, armor: [5, 6, 7, 8].map((s) => bot.inventory.slots[s]).filter(Boolean).map((i) => i.name) };
  },
  find_block({ name, radius }) {
    const type = bot.registry.blocksByName[plain(name)];
    if (!type) throw new Error(`não conheço o bloco ${plain(name)}`);
    return { found: bot.findBlocks({ matching: type.id, maxDistance: clamp(radius, 1, 64, 32), count: 8 }).map(short) };
  },
  look_around({ radius }) {
    const r = Math.floor(clamp(radius, 2, 16, 8));
    const c = bot.entity.position.floored();
    const draw = letters();
    const top = [];
    const height = [];
    for (let z = c.z - r; z <= c.z + r; z++) {
      let row = '';
      let ups = '';
      for (let x = c.x - r; x <= c.x + r; x++) {
        let y = c.y + 14;
        while (y > c.y - 14 && /^(air|cave_air|void_air|short_grass|tall_grass|fern|large_fern)$/.test(bot.blockAt(new Vec3(x, y, z))?.name || 'air')) y--;
        const up = y - (c.y - 1);
        row += x === c.x && z === c.z ? '@' : draw.of(bot.blockAt(new Vec3(x, y, z)));
        ups += up >= 0 ? (up > 9 ? '+' : up) : up < -8 ? '-' : 'abcdefgh'[-up - 1];
      }
      top.push(`z=${z} ${row}`);
      height.push(`z=${z} ${ups}`);
    }
    return {
      how_to_read: 'visto de cima: em cima é o norte, à direita é o leste; a primeira letra de cada linha é x_from; @ é você',
      x_from: c.x - r, x_to: c.x + r, blocks_on_top: top, legend: draw.legend(),
      height: { read: `0 = chão no nível dos seus pés (y=${c.y - 1}); 1 a 9 = tantos blocos acima; a = 1 abaixo, b = 2 abaixo...`, rows: height },
    };
  },
  view({ x1, y1, z1, x2, y2, z2 }) {
    const n = [x1, y1, z1, x2, y2, z2].map((v) => Math.floor(Number(v)));
    if (!n.every(Number.isFinite)) throw new Error('diga x1,y1,z1,x2,y2,z2');
    const [ax, ay, az] = [0, 1, 2].map((i) => Math.min(n[i], n[i + 3]));
    const [bx, by, bz] = [0, 1, 2].map((i) => Math.max(n[i], n[i + 3]));
    if ((bx - ax + 1) * (by - ay + 1) * (bz - az + 1) > 3000 || bx - ax > 31 || bz - az > 31) throw new Error('grande demais: até 3000 blocos');
    if (!bot.blockAt(new Vec3(ax, ay, az)) || !bot.blockAt(new Vec3(bx, ay, bz))) throw new Error('longe demais para ver: chegue mais perto');
    const draw = letters();
    const layers = [];
    for (let y = ay; y <= by; y++) {
      const rows = [];
      for (let z = az; z <= bz; z++) { let row = ''; for (let x = ax; x <= bx; x++) row += draw.of(bot.blockAt(new Vec3(x, y, z))); rows.push(row); }
      layers.push({ y, rows });
    }
    return { x: ax, y: ay, z: az, layers, legend: draw.legend(), how_to_read: 'igual à planta do build_plan: andares de baixo para cima, linhas de norte para sul, letras de oeste para leste; espaço = vazio' };
  },
  find_flat({ size, radius, many }) {
    const n = Math.floor(clamp(size, 3, 20, 9));
    const r = Math.floor(clamp(radius, n, 48, 40));
    const c = bot.entity.position.floored();
    const W = 2 * r + 1;
    const h = new Array(W * W).fill(null);
    for (let i = 0; i < W; i++) for (let k = 0; k < W; k++) {
      let y = c.y + 16;
      while (y > c.y - 24 && /^(air|cave_air|void_air|short_grass|tall_grass|fern|large_fern)$/.test(bot.blockAt(new Vec3(c.x - r + i, y, c.z - r + k))?.name || 'air')) y--;
      const b = bot.blockAt(new Vec3(c.x - r + i, y, c.z - r + k));
      if (b && NATURAL.has(b.name) && b.boundingBox === 'block' && y > c.y - 24) h[i * W + k] = y;
    }
    const spots = [];
    for (let i = 0; i + n <= W; i++) for (let k = 0; k + n <= W; k++) {
      const y = h[(i + (n >> 1)) * W + k + (n >> 1)];
      if (y === null) continue;
      let off = 0;
      for (let a = 0; a < n && off <= n; a++) for (let b = 0; b < n; b++) { const v = h[(i + a) * W + k + b]; if (v === null || Math.abs(v - y) > 1) { off = 999; break; } if (v !== y) off++; }
      if (off <= n) spots.push({ x: c.x - r + i, z: c.z - r + k, ground_y: y, size: n, blocks_to_level: off, distance: Math.round(Math.hypot(i + n / 2 - r, k + n / 2 - r)) });
    }
    spots.sort((a, b) => a.blocks_to_level - b.blocks_to_level || a.distance - b.distance);
    const out = [];
    for (const s of spots) if (out.length < (many === true ? 60 : 4) && !out.some((o) => Math.abs(o.x - s.x) < n && Math.abs(o.z - s.z) < n)) out.push(s);
    if (!out.length) return { found: [], note: `nada plano de ${n}x${n} a até ${r} blocos: ande uns 60 e procure de novo` };
    return { found: out, note: 'x e z são o canto noroeste; na planta com piso embutido, y = ground_y' };
  },
  // For the other player's body: what is hers, so that he keeps off it. And the other way round.
  areas() { return { boxes: [...mine.houses.filter((k) => k.size).map((k) => [k.x, k.z, k.x + k.size - 1, k.z + k.size - 1]), ...annexes().map((b) => [b.x1, b.z1, b.x2, b.z2]), ...mine.farms.filter((f) => f.dimension === 'overworld').map((f) => [f.x - f.r - 1, f.z - f.r - 1, f.x + f.r + 1, f.z + f.r + 1])] }; },
  neighbors({ boxes }) { NEIGHBOR = boxes.filter((b) => b.length === 4 && b.every(Number.isFinite)); return { known: NEIGHBOR.length }; },
  mark_place({ name, x, y, z, forget }) {
    const what = String(name ?? '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 40);
    if (!what) throw new Error('dê um nome ao lugar');
    mine.places = mine.places.filter((m) => m.name.toLowerCase() !== what.toLowerCase());
    if (!forget) { const p = bot.entity.position; mine.places.push({ name: what, ...short(new Vec3(Number(x ?? p.x), Number(y ?? p.y), Number(z ?? p.z))), dimension: plain(bot.game.dimension) }); mine.places = mine.places.slice(-40); }
    save();
    return { my_places: mine.places };
  },
  async climb_out(_, script) {
    return run('sair do buraco', async (me) => {
      if (below()) { if (!(await outOfMine(me))) throw new Error('não achei o caminho até a entrada da mina: use home go'); return { out: true, by: 'a entrada da mina', at: short(bot.entity.position) }; }
      if (!inHole()) throw new Error(buried() ? 'aqui não é a mina nem um buraco que dê para tapar: use home go' : `você já está fora: não está na mina nem em buraco nenhum, vida ${Math.round(bot.health)}. Siga com o que ia fazer`);
      const out = await climbOut(me);
      if (!out) throw new Error('não consegui abrir degraus: tem parede que não é minha, água ou lava encostada');
      return { out: true, at: short(bot.entity.position) };
    }, script, 10 * 60 * 1000);
  },
  async stairs_down({ to_y, toward }, script) {
    const goal = Math.floor(clamp(to_y, -58, 320, NaN));
    if (!Number.isFinite(goal)) throw new Error('diga to_y, a altura onde quer chegar');
    noNewHole(script);
    return run('cavar escada', async (me) => {
      const found = {};
      let stop = '';
      await center();
      if (whereIn(bot.entity.position.floored()) && !(mine.pit && bot.entity.position.y < mine.pit.y - 10)) throw new Error('nunca cave dentro de casa ou da horta: saia, ou use mine_trip');
      let way = Object.hasOwn(LINE, toward || '') ? SIDES[toward] : SIDEWAYS.find((d) => mayDig(bot.blockAt(bot.entity.position.floored().plus(d).offset(0, -1, 0)))) || SIDEWAYS[0];
      const start = short(bot.entity.position);
      let steps = 0;
      while (bot.entity.position.y > goal + 0.5) {
        check(me);
        await upkeep();
        const at = bot.entity.position.floored();
        const to = at.plus(way).offset(0, -1, 0);
        const cut = [3, 2, 1, 0].map((k) => to.offset(0, k, 0));  // a block of headroom more than it takes
        const near6 = [...cut, to.offset(0, -1, 0)].flatMap((p) => [p, ...FACES.map((f) => p.plus(f))]);
        if (near6.some((p) => /^(lava|water)$/.test(bot.blockAt(p)?.name || ''))) { stop = 'água ou lava logo à frente'; break; }
        if (bot.blockAt(to.offset(0, -1, 0))?.boundingBox !== 'block') {  // a cave: a floor of her own under the next step
          const own_ = ['cobblestone', 'cobbled_deepslate', 'dirt', 'andesite', 'diorite', 'granite', 'tuff'].find((n) => count(n));
          if (!own_ || !(await place(own_, to.offset(0, -1, 0)).catch(() => { check(me); return false; }))) { stop = 'abre numa caverna logo à frente'; break; }
        }
        const wall = cut.map((p) => bot.blockAt(p)).find((b) => b.boundingBox !== 'empty' && !mayDig(b));
        if (wall) { stop = `${wall.name} no caminho não é seu`; break; }
        for (const p of cut) { const b = bot.blockAt(p); if (b.boundingBox !== 'empty') { try { await dig(b); } catch (e) { check(me); stop = e.message; break; } } }
        if (stop) break;
        await walk(new goals.GoalBlock(to.x, to.y, to.z), 8000);
        for (const p of cut) await vein(p, me, found);
        if (!bot.entity.position.floored().equals(to)) await walk(new goals.GoalBlock(to.x, to.y, to.z), 15000).catch(() => {});
        if (++steps % 7 === 0 && count('torch')) { try { await place('torch', bot.entity.position.floored().minus(way).offset(0, 1, 0)); } catch (e) { check(me); } }
        stop = enough();
        if (stop) break;
        me.progress = `y=${Math.floor(bot.entity.position.y)}`;
        if (steps % 4 === 0) await pickUp(4, me);
      }
      await pickUp(5, me);
      return { from: start, at: short(bot.entity.position), ...(stop ? { stopped: stop } : {}), ...(Object.keys(found).length ? { ores: found } : {}), note: 'a escada dá para subir andando' };
    }, script, 14 * 60 * 1000);
  },
  async go_to({ x, y, z }, script) {
    if (!script && mine.fell >= 2 && y !== undefined && y !== null && mine.graves.some((g) => Math.hypot(g.x - x, g.y - y, g.z - z) < 10 && g.y < bot.entity.position.y - 12)) throw new Error('você já morreu 2 vezes indo a essa lápide: o seu corpo se equipa e chama o outro para irem juntos, sozinho. Faça outra coisa em casa enquanto isso');
    return run('andar', async (me) => { if (y === undefined || y === null) await travel(+x, null, +z, me); else { const want = new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z)); if (!below() && want.distanceTo(bot.entity.position) > 40 && Math.abs(want.y - bot.entity.position.y) < 30) await travel(+x, null, +z, me); const by = standBy(want); if (by) me.instead = true; const to = by || want; await travel(to.x, to.y, to.z, me); } return { arrived: short(bot.entity.position), ...(me.instead ? { note: 'o ponto que você deu é um bloco sólido: fui para o lugar livre mais perto dele' } : {}), ...(me.by_boat ? { by_boat: me.by_boat } : {}), ...(me.swimming ? { swimming: me.swimming } : {}) }; }, script, 10 * 60 * 1000);
  },
  async follow({ name }) {
    const e = player(name);
    await halt();
    bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true);
    return { following: plain(name) };
  },
  async come_to({ name }, script) {
    const p = player(name).position;
    return run('andar', async () => { await walk(new goals.GoalNear(p.x, p.y, p.z, 2)); return { arrived: short(bot.entity.position) }; }, script);
  },
  // `order`: a player said it. On her own she does not call off the way to her grave.
  async stop({ order } = {}) {
    if (fetching() && !order) throw new Error(busyWith());
    if (fetching()) for (const g of mine.graves) g.next = Math.max(g.next, Date.now() + 5 * 60000); await halt();
    return { stopped: true };
  },
  async look_at({ name, x, y, z }) {
    await bot.lookAt(name ? player(name).position.offset(0, 1.6, 0) : new Vec3(+x, +y, +z), true);
    return {};
  },
  async ask_tpa({ name }, script) {
    const who = plain(name).slice(0, 17);
    if (!who) throw new Error('nome inválido');
    return run('teleporte', async (me) => {  // an action of its own: nothing walks her away while the other one answers
      const said = [];
      const hear = (text, position) => { if (position !== 'chat') said.push(String(text).slice(0, 150)); };
      bot.on('messagestr', hear);
      const [from, world] = [bot.entity.position.clone(), bot.game.dimension];
      try {
        bot.chat(`/tpa ${who}`);
        me.progress = `esperando ${who} aceitar o teleporte`;
        for (let i = 0; i < 180; i++) {
          await sleep(500);
          check(me);
          if (bot.game.dimension === world && bot.entity.position.distanceTo(from) < 16) continue;
          await sleep(1000);
          return { arrived: short(bot.entity.position), note: `você está com ${who}` };
        }
      } finally { if (bot) bot.removeListener('messagestr', hear); }
      return { arrived: false, server_said: said.slice(0, 3), note: `${who} não aceitou em 90 segundos (é com /tpaccept)` };
    }, script);
  },
  async wait() {
    const me = job;
    if (!me || me.done) return { note: 'não há nada em andamento' };
    me.told = true;  // the answer goes here, not as news
    const r = await Promise.race([me.end, sleep(80000)]);
    if (r) return { finished: me.name, result: r };
    me.told = false;
    return { running: me.name, progress: me.progress, note: 'ainda fazendo; pode chamar wait de novo' };
  },
  async kit({ name }, script) {
    if (!HAS('kits')) throw new Error('este servidor não tem kits');
    const wait = Object.hasOwn(KITS, name) ? KITS[name] : 0;
    if (!wait) throw new Error(`kits que você pode pegar: ${Object.keys(KITS).join(', ')}`);
    const left = Math.ceil(((kitAt[name] || 0) + wait * 1000 - Date.now()) / 1000);
    if (left > 0) throw new Error(`o kit ${name} só daqui a ${left} s`);
    if (bot.inventory.emptySlotCount() < 4) throw new Error('inventário cheio: libere 4 espaços antes, ou o kit cai no chão');
    if (name === 'tools') {
      const kinds = ['sword', 'pickaxe', 'axe', 'shovel'];
      const lacking = () => kinds.filter((k) => !bestOf(k) || wornOut(bestOf(k)));
      if (!lacking().length) throw new Error('você já tem espada, picareta, machado e pá: não precisa de kit');
      if (myChests(64).some((c) => !c.known || lacking().some((k) => Object.keys(c.known.items).some((n) => n.endsWith(`_${k}`))))) {
        const got = await run('pegar ferramentas no baú', async (me) => ({ from_chest: await bringGear(lacking(), me) }), script);
        if (got.running || !lacking().length) return { ...got, note: 'tinha no seu baú: peguei de lá, sem kit' };
      }
      if (bot.inventory.emptySlotCount() < 4) throw new Error('inventário cheio: guarde as sobras com store');
    }
    const had = ops.inventory().items;
    const said = [];
    const hear = (text, position) => { if (position !== 'chat') said.push(String(text).slice(0, 150)); };
    kitAt[name] = Date.now();
    bot.on('messagestr', hear);
    bot.chat(`/kit ${name}`);
    await sleep(1500);
    if (!bot) throw new Error('fora do jogo');
    bot.removeListener('messagestr', hear);
    const got = {};
    for (const [k, n] of Object.entries(ops.inventory().items)) if (n > (had[k] || 0)) got[k] = n - (had[k] || 0);
    return { got, server_said: said.slice(0, 3) };
  },
  async home({ action, name }, script, direct = false) {
    if (!HAS('essentials')) throw new Error('este servidor não tem /home');
    const what = String(name || 'casa').toLowerCase();
    if (!/^[a-z0-9_]{1,16}$/.test(what)) throw new Error('nome da home: só letras sem acento, números e _');
    if (action !== 'go' && action !== 'set' && action !== 'delete') throw new Error('action: go, set ou delete');
    const have = Object.keys(mine.homes);
    if (action !== 'set' && !mine.homes[what]) throw new Error(have.length ? `você tem: ${have.join(', ')}` : 'você ainda não marcou nenhuma home (action set)');
    if (action === 'set' && !mine.homes[what] && have.length >= HOMES) throw new Error(`no máximo ${HOMES} homes, como todo jogador: ${have.join(', ')}. Apague uma com delete`);
    return run('home', async (me) => {
      if (action === 'go' && !direct && bot.health > 8) await outOfMine(me);  // out by the entrance, and home from there
      const said = [];
      const hear = (text, position) => { if (position !== 'chat') said.push(String(text).slice(0, 150)); };
      const from = bot.entity.position.clone();
      let jumped = false;
      const moved = () => { jumped = true; };
      bot.on('messagestr', hear);
      bot.once('forcedMove', moved);
      const refused = () => said.some((t) => /error|erro|cannot|não pode/i.test(t));
      bot.chat(`/${{ go: 'home', set: 'sethome', delete: 'delhome' }[action]} ${what}`);
      for (let i = 0; i < 30 && !(action === 'go' ? jumped : said.length); i++) { check(me); await sleep(100); }
      await sleep(action === 'go' ? 1500 : 200);
      if (action === 'set' && refused() && what === 'casa') {  // the server's limit counts the old one: that one goes first, under either name
        for (const n of ['casa', 'home']) { bot.chat(`/delhome ${n}`); await sleep(700); }
        said.length = 0;
        bot.chat('/sethome casa');
        for (let i = 0; i < 30 && !said.length; i++) { check(me); await sleep(100); }
        await sleep(200);
      }
      if (!bot) throw new Error('fora do jogo');
      bot.removeListener('messagestr', hear);
      bot.removeListener('forcedMove', moved);
      if (action === 'go') {
        if (!jumped) throw new Error(`o teleporte não aconteceu: ${said.join(' / ')}`);
        return { at: short(bot.entity.position), traveled: Math.round(from.distanceTo(bot.entity.position)) };
      }
      if (!said.length) throw new Error('o servidor não respondeu');
      if (action === 'set' && refused()) throw new Error(`o servidor não marcou: ${said.join(' / ')}`);
      if (action === 'set') mine.homes[what] = { ...short(from), dimension: plain(bot.game.dimension) }; else delete mine.homes[what];
      save();
      return { homes: mine.homes, server_said: said.slice(0, 2) };
    }, script);
  },
  async build({ item, boxes, against }, script) {
    const name = plain(item);
    if (against && !SIDES[against]) throw new Error('against: down, up, north, south, east ou west');
    if (/_bed$/.test(name)) throw new Error('cama se põe com home_bed');
    const block = /^mini_/.test(name) ? 'player_head' : itemNamed(name)?.name || name;
    if (UNSAFE.test(block) || UNSAFE.test(name.toLowerCase())) throw new Error(`não posso colocar ${name}`);
    if (!bot.registry.blocksByName[block]) throw new Error(`${name} não é um bloco`);
    const todo = cells(boxes);
    if (block === 'chest' && !script) { const h = readHouse(); if (h && todo.some((p) => floorAt(h, p) !== undefined)) throw new Error('baú dentro de casa se põe com furnish (item chest, e floor para escolher o andar): ele acha a parede e vira para a sala'); }
    const missing = todo.filter((p) => empty(bot.blockAt(p))).length;
    const creative = bot.game.gameMode === 'creative' && !count(name);
    if (!creative && !count(name) && !inChests(name, 64)) throw new Error(`você não tem ${name}, nem nos seus baús; faltam ${missing}`);
    const slot = creative ? [36, 37, 38, 39, 40, 41, 42, 43, 44].find((s) => !bot.inventory.slots[s]) : null;
    if (creative && slot === undefined) throw new Error('sem espaço na barra');
    // In creative the material appears for this build only: nothing made there goes back to survival with her.
    if (creative) await bot.creative.setInventorySlot(slot, new (require('prismarine-item')(bot.registry))(bot.registry.itemsByName[name].id, 1));
    const cleanUp = async () => { if (creative && bot) await bot.creative.setInventorySlot(slot, null); };
    return run('construir', async (me) => { try {
      if (!creative && count(name) < missing && inChests(name, 64)) await bring({ [name]: missing }, me);
      let left = todo.filter((p) => empty(bot.blockAt(p)));
      const total = left.length;
      const taken = {};
      for (const p of todo) { const b = bot.blockAt(p); if (!empty(b)) taken[b.name] = (taken[b.name] || 0) + 1; }
      const full = Object.keys(taken).length ? { already_occupied_by: taken, note: 'só coloco onde está vazio; para trocar, tire antes com dig' } : {};
      let done = 0;
      let why = '';
      for (let pass = 0; pass < 4 && left.length; pass++) {
        const later = [];
        for (const p of left) {
          check(me);
          me.progress = `${done}/${total}`;
          try {
            if (await place(name, p, against)) done++; else later.push(p);
          } catch (e) {
            if (/^acabou/.test(e.message)) return { placed: done, of: total, stopped: e.message, ...full };
            check(me);
            why = e.message;
            if (empty(bot.blockAt(p))) later.push(p); else done++;
          }
        }
        if (later.length === left.length) break;
        left = later;
      }
      return { placed: done, of: total, ...full, ...(done < total ? { problem: why || 'sem bloco vizinho para apoiar' } : {}) };
    } finally { await cleanUp(); }
    }, script);
  },
  async gear({ tools }, script) {
    const all = { ...COST, ...ARMOR, shield: 1 };
    const kinds = Array.isArray(tools) && tools.length ? tools.map(plain).filter((k) => all[k]) : ['pickaxe', 'shield', 'sword', 'chestplate', 'leggings', 'helmet', 'boots', 'axe', 'shovel'];
    if (!kinds.length) throw new Error(`tools: ${Object.keys(all).join(', ')}`);
    return run('fazer equipamento', async (me) => {
      const made = [];
      const problems = [];
      const from_chest = await bringGear(kinds, me);
      const metal = (stuff) => kinds.filter((k) => !PLAIN.has(k) && (k === 'shield' ? stuff === 'iron_ingot' : !bestOf(k) || wornOut(bestOf(k)) || tierOf(bestOf(k)) < TIERS.indexOf(stuff.split('_')[0]))).reduce((n, k) => n + (all[k] || 0), 0);
      await bring({ diamond: metal('diamond'), iron_ingot: metal('iron_ingot'), copper_ingot: metal('copper_ingot') + (kinds.includes('shield') && !bestOf('shield') ? 1 : 0), stick: 2 }, me);
      const make = async (item, n) => { const r = await ops.craft({ item, count: n }, me); if (!r.made) throw new Error(`não consegui fazer ${item}`); };
      const wood = async (n) => { // planks of one kind, from her logs if needed
        if (planks() && count(planks()) >= n) return;
        const log = bot.inventory.items().find((i) => /_(log|stem)$/.test(i.name));
        if (log) await make(log.name.replace(/^stripped_/, '').replace(/_(log|stem)$/, '_planks'), n);
      };
      for (const kind of kinds) {
        check(me);
        const tier = better(kind);
        if (!tier) continue;
        try {
          if (COST[kind] && count('stick') < 2) { await wood(2); await make('stick', 4); }
          if (tier === 'wooden') await wood(COST[kind]);
          if (kind === 'shield') await wood(6);
          const item = kind === 'shield' ? 'shield' : `${tier}_${kind}`;
          if (item === 'shield' && count('copper_ingot')) await copperShield(me); else await make(item, 1);
          made.push(item);
        } catch (e) { check(me); problems.push(`${kind}: ${e.message}`); }
      }
      const put_on = await dress();
      return { made, ...(from_chest.length ? { from_chest } : {}), put_on, ...(problems.length ? { problems } : {}), gear: gearNow() };
    }, script);
  },
  async tunnel({ length, direction: toward }, script) {
    const n = Math.floor(clamp(length, 4, 100, 32));
    const way = SIDES[toward];
    if (!way || way.y) throw new Error('direction: north, south, east ou west');
    noNewHole(script);
    return run('minerar', async (me) => {
      const found = {};
      let done = 0;
      let stop = '';
      let rough = 0;
      await center();
      while (done < n) {
        check(me);
        await upkeep();
        stop = enough();
        if (stop) break;
        const to = bot.entity.position.floored().plus(way);
        const cut = [to.offset(0, 2, 0), to.offset(0, 1, 0), to];
        if (mine.pit && to.y < mine.pit.y - 5 && cut.some((p) => crust(p, 3))) { stop = 'a superfície está logo ali: a mina só tem uma saída'; break; }
        if (cut.some(risky) || /^(lava|water)$/.test(bot.blockAt(to.offset(0, -1, 0))?.name || '')) { stop = 'água ou lava logo à frente'; break; }
        if (bot.blockAt(to.offset(0, -1, 0))?.boundingBox !== 'block') { stop = 'o chão acaba à frente (caverna)'; break; }
        const wall = cut.map((p) => bot.blockAt(p)).find((b) => b.boundingBox !== 'empty' && !mayDig(b));
        if (wall) { stop = `${wall.name} no caminho não é seu`; break; }
        try {
          for (const p of cut) if (bot.blockAt(p).boundingBox !== 'empty') await dig(bot.blockAt(p));
          await sleep(120);
          if (cut.some((p) => bot.blockAt(p).boundingBox !== 'empty')) { if (++rough > 12) { stop = 'cascalho ou areia caindo sem parar'; break; } continue; }
          await walk(new goals.GoalBlock(to.x, to.y, to.z), 8000);
        } catch (e) { check(me); stop = e.message; break; }
        rough = 0;
        done++;
        for (const p of cut) await vein(p, me, found);
        if (!bot.entity.position.floored().equals(to)) await walk(new goals.GoalBlock(to.x, to.y, to.z), 15000).catch(() => {});
        if (done % 8 === 0 && count('torch')) { try { await place('torch', bot.entity.position.floored().minus(way)); } catch (e) { check(me); } }
        if (done % 6 === 0) await pickUp(5, me);
        me.progress = `${done}/${n} ${JSON.stringify(found)}`;
      }
      await pickUp(8, me);
      return { dug: done, ores: found, ...(stop ? { stopped: stop } : {}), at: short(bot.entity.position), gear: gearNow() };
    }, script, 14 * 60 * 1000);
  },
  house() {
    const h = readHouse();
    if (!h) throw new Error('não acho casa sua com porta por perto (até uns 60 blocos): vá até ela, ou faça uma com build_house');
    return houseReport(h);
  },
  async repair_house(_, script) { return run('consertar a casa', mendHouse, script, 10 * 60 * 1000); },
  async tidy_chests(_, script) { return run('arrumar os baús', tidyChests, script, 20 * 60 * 1000); },
  async furnish({ item, floor }, script) {
    const name = plain(item) === 'bed' ? bot.inventory.items().find((i) => /_bed$/.test(i.name))?.name || 'white_bed' : plain(item);
    if (!/chest$|barrel$|furnace$|smoker$|crafting_table$|_bed$|torch$|lantern$|bookshelf$/.test(name)) throw new Error('furnish: chest, barrel, furnace, smoker, crafting_table, torch, lantern, bookshelf ou uma cama');
    return run('mobiliar', async (me) => { if (!count(name)) await ops.craft({ item: name, count: 1 }, me); return furnishWith(name, me, floor); }, script);
  },
  chests({ item }) {
    const q = plain(item);
    const list = myChests(400).map((c) => ({ ...short(c.p), away: Math.round(c.away), inside_house: whereIn(c.p) === 'casa', ...floorNote(c.p), ...(c.known ? { seen_min_ago: Math.round((Date.now() - c.known.seen) / 60000), free_slots: c.known.free, items: Object.fromEntries(Object.entries(c.known.items).filter(([n]) => !q || n.includes(q))) } : { items: 'nunca aberto: abra com chest' }) }));
    return { chests: list };
  },
  async throw_away({ items }, script) { return run('jogar o lixo fora', (me) => throwAway((Array.isArray(items) ? items : []).slice(0, 12), me), script, 12 * 60 * 1000); },
  async activity(args, script) { return run('atividade', (me) => pastime(args, me), script, 20 * 60 * 1000); },
  // This server's stonecutter turns one block into eight small ones, which are heads.
  async mini_block({ block, count: want }, script) {
    const name = plain(block).replace(/^mini_/, '');
    if (!bot.registry.itemsByName[name]) throw new Error(`não conheço ${name}`);
    return run('fazer mini blocos', async (me) => {
      const n = Math.ceil(clamp(want, 1, 128, 8) / 8);
      await bring({ [name]: n }, me);
      if (count(name) < n) throw new Error(`faltam ${n - count(name)} ${name}`);
      const find = () => bot.findBlock({ matching: bot.registry.blocksByName.stonecutter.id, maxDistance: 32 });
      if (!find()) {
        await bring({ stonecutter: 1 }, me);
        if (!count('stonecutter')) { await bring({ stone: 3, iron_ingot: 1 }, me); await ops.craft({ item: 'stonecutter', count: 1 }, me).catch(() => check(me)); }
        if (!count('stonecutter')) throw new Error('falta um stonecutter: 3 stone (cobblestone assada) e 1 iron_ingot');
        const at = bot.entity.position.floored();
        const p = SIDEWAYS.flatMap((d) => [at.plus(d), at.plus(d.scaled(2))]).find((q) => empty(bot.blockAt(q)) && !wet(q) && solid(bot.blockAt(q.offset(0, -1, 0))));
        if (!p || !(await place('stonecutter', p))) throw new Error('sem lugar para o stonecutter aqui');
        await sleep(300);
      }
      const saw = find();
      await near(saw.position);
      await bot.activateBlock(saw);
      for (let i = 0; i < 30 && !bot.currentWindow; i++) await sleep(100);
      const w = bot.currentWindow;
      if (!w) throw new Error('o stonecutter não abriu');
      const before = tally();
      try {
        const from = slotsOf(w).find((i) => i && idOf(i) === name);
        const source = from.slot;
        await click(source);
        for (let i = 0; i < n; i++) await click(0, 1);
        if (w.selectedItem) await click(source);
        let found = false;
        for (let i = 0; i < 60 && !found; i++) {  // the button of the small one is not told: each is tried until it shows
          check(me);
          bot._client.write('enchant_item', { windowId: w.id, enchantment: i });
          await sleep(150);
          found = w.slots[1]?.name === 'player_head';
        }
        if (!found) throw new Error(`não existe mini de ${name}`);
        await click(1, 0, 1);
        await sleep(300);
      } finally {
        if (w.slots[0]) await click(0, 0, 1).catch(() => {});
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
        await sleep(300);
      }
      const now = tally();
      return { made: Object.fromEntries(Object.entries(now).filter(([k, v]) => /^mini_/.test(k) && v > (before[k] || 0)).map(([k, v]) => [k, v - (before[k] || 0)])), note: 'ponha com build ou na planta do build_plan, pelo nome mini_...' };
    }, script);
  },
  async trade(args, script) { return run('negociar', (me) => trade(args, me), script, 12 * 60 * 1000); },
  async horse(args, script) { return run('cavalo', (me) => horseWork(args, me), script, 20 * 60 * 1000); },
  models({ kind }) { return showModel(kind); },
  async add_door(args, script) { return run('pôr porta', (me) => addDoor(args, me), script, 3 * 60 * 1000); },
  async clean_yard({ look } = {}, script) { return look ? cleanYard({ look }) : run('limpar em volta de casa', (me) => cleanYard({}, me), script, 75 * 60 * 1000); },
  async remodel(args, script) { return run('remodelar', (me) => remodel(args, me), script, 15 * 60 * 1000); },
  async water_well(args, script) { return run('fazer o poço', (me) => growSpring(args, me), script, 15 * 60 * 1000); },
  async nether_portal(_, script) { return run('fazer o portal', growPortal, script, 60 * 60 * 1000); },
  async nether_trip(args, script) { return run('ir ao Nether', (me) => netherTrip(args, me), script, 90 * 60 * 1000); },
  async rail(args, script) { return run('trilho', (me) => railWork(args, me), script, 40 * 60 * 1000); },
  async rail_tunnel(args, script) { return run('túnel com trilho', (me) => railTunnel(args, me), script, 40 * 60 * 1000); },
  async decorate(_, script) { return run('enfeitar', decorate, script, 20 * 60 * 1000); },
  async build_path(_, script) { return run('fazer o caminho', growPath, script, 40 * 60 * 1000); },
  async bundle({ action }, script) {
    if (action !== 'guardar' && action !== 'tirar') throw new Error('action: guardar ou tirar');
    return run('arrumar bundle', async (me) => {
      const made = action === 'guardar' ? await makeBundles(me).catch(() => { check(me); return 0; }) : 0;
      if (!bundles().length) throw new Error('você não tem bundle: precisa de 1 leather (vaca) e 1 string (aranha), e ele sai aqui mesmo');
      const moved = action === 'guardar' ? await fillBundles(me) : await emptyBundles(me);
      return { ...(made ? { made } : {}), [action === 'guardar' ? 'packed' : 'taken_out']: moved, in_bundles: bundled(), free_slots: bot.inventory.emptySlotCount() };
    }, script);
  },
  async light_up(_, script) { return run('iluminar', lightUp, script, 10 * 60 * 1000); },
  async move_house(args, script) { return run('mudar de casa', (me) => moveHouse(args, me), script, 90 * 60 * 1000); },
  async build_house(args, script) { return run('construir a casa', (me) => growHouse(args, me), script, 18 * 60 * 1000); },
  async get_food({ count: want }, script) { return run('comida', (me) => getFood(Math.floor(clamp(want, 1, 64, 16)), me), script, 12 * 60 * 1000); },
  async build_farm(args, script) { return run('fazer a horta', (me) => growFarm(args, me), script, 15 * 60 * 1000); },
  async mine_trip(args, script) { return run('ir à mina', (me) => mineTrip(args, me), script, 75 * 60 * 1000); },
  mine_map() { return { pit: mine.pit || 'ainda não tem mina', ...(mine.mines?.length ? { mines: minesKnown() } : {}), old: (mine.old_pits || []).map((m) => ({ entrance: `${m.x},${m.y},${m.z}`, bottom: m.bottom, galleries: m.n })) }; },
  async day() {
    if (job && !job.done) return { busy: job.name };
    if (!mine.home && !mine.homes.casa && !readHouse()) return { nothing_left: true };  // no place of her own yet: choosing it is not for a checklist
    if (mine.wish || (mine.move && Date.now() > (mine.move.next || 0))) return run('rotina', (me) => moveHouse({}, me), null, 90 * 60 * 1000);  // a move under way comes before the checklist
    if (ovenDue()) return run('rotina', emptyOven, null, 5 * 60 * 1000);
    if (!dayLeft().length || (night() && mine.day.slept === mine.day.n && !dayLeft().includes('forno'))) return { nothing_left: true };
    return run('rotina', doDay, null, 90 * 60 * 1000);
  },
  async build_plan({ x, y, z, layers, legend, asked_by, what }, script) {
    if (layers) { const design = { x, y, z, layers, legend }; readDesign(design); artPlace(design, asked_by); newWork(design, what, asked_by); if (what) design.what = String(what).slice(0, 60); mine.design = design; save(); }
    if (!mine.design) throw new Error('mande a planta: x, y, z, layers e legend');
    return run('construir a planta', (me) => buildDesign(mine.design, me), script, 15 * 60 * 1000);
  },
  async dig({ boxes, own_place, fill, asked_by }, script) {
    if (asked_by && !askedFor(asked_by)) throw new Error('asked_by é o nome do jogador que pediu, e ele precisa estar online');
    let left = cells(boxes, 512);
    const home_ = readHouse();
    const hers = own_place === true ? [] : left.map((p) => zoneOf(p, home_)).filter(Boolean);
    if (hers.length) throw new Error(`${hers.length} desses blocos são da sua ${hers[0]}: se é de propósito, mande own_place: true`);
    const feet = Math.floor(bot.entity.position.y);
    for (const b of Array.isArray(boxes) ? boxes : [boxes]) {
      const [w, h, d] = ['x', 'y', 'z'].map((k) => Math.abs(b[`${k}1`] - (b[`${k}2`] ?? b[`${k}1`])) + 1);
      const p = new Vec3(Math.floor(b.x1), Math.min(b.y1, b.y2 ?? b.y1), Math.floor(b.z1));
      if (h > 2 && Math.min(w, d) === 1 && Math.max(w, d) < h && p.y < feet - 2 && NATURAL.has(bot.blockAt(p)?.name)) throw new Error('isso é um poço reto para baixo: nunca. Para descer use stairs_down');
    }
    const into = fill ? plain(fill) : '';
    if (into && !bot.registry.blocksByName[into]) throw new Error(`fill: ${into} não é um bloco`);
    if (!into && (!script || script.name === 'script')) {  // her own idea, not a step of something else
      if (left.some((p) => { const b = bot.blockAt(p); return b && NATURAL.has(b.name) && !owns(b) && !mine.scaffold.includes(spot(p)) && (crust(p) ? underHome(p) && p.y < (mine.homes.casa?.y ?? p.y) - 1 : cellarOf(p)); })) throw new Error('esse chão fica embaixo das casas e não se tira: terra é longe daqui, de dia (collect), e o porão quem cava é o remodel');
      const ground = left.filter((p) => crust(p) && !owns(bot.blockAt(p)));
      if (ground.length && below()) throw new Error('isso abre a mina para a rua: ela tem uma saída só. climb_out leva você até a entrada');
      if (ground.length && !asked_by && ringed(ground) > 0.6) throw new Error('isso deixa um buraco no chão, e chão não se cava: pedra e minério são com mine_trip, terra é com collect, caminho com build_path, trilho com rail. Para trocar o bloco do chão por outro, mande fill com o bloco novo. Se um jogador pediu para tirar esse terreno, mande asked_by com o nome dele');
    }
    return run('quebrar', async (me) => {
      const stays = async (p) => { await sleep(200); return !empty(bot.blockAt(p)); };  // the server took it
      if (into && count(into) < left.length) await bring({ [into]: left.length - count(into) }, me).catch(() => check(me));
      if (into && !count(into) && bot.game.gameMode === 'survival') throw new Error(`falta ${into} para pôr no lugar`);
      let dug = 0;
      let refused = 0;
      let why = '';
      // Nearest first, through whatever is in front, and again while it opens the way to more.
      for (let progress = true; progress && left.length;) {
        progress = false;
        const later = [];
        const at = bot.entity.position.offset(0, 1.6, 0);
        for (const p of left.sort((a, c) => (asked_by ? c.y - a.y : 0) || a.distanceTo(at) - c.distanceTo(at))) {  // a hill comes down from its top
          check(me);
          const b = bot.blockAt(p);
          if (into && empty(b) && count(into)) { try { if (await place(into, p) && await stays(p)) { dug++; progress = true; } else later.push(p); } catch (e) { check(me); why = e.message; later.push(p); } continue; }
          if (!b || b.name.endsWith('air') || b.name === 'water' || b.name === 'lava') continue;
          if (!b.diggable) { refused++; continue; }
          if (into && (b.name === into || !count(into))) continue;
          try { await dig(b); progress = true; if (into && !(await place(into, p) && await stays(p))) { later.push(p); continue; } dug++; me.progress = `${dug}`; } catch (e) { check(me); why = e.message; later.push(p); }
        }
        left = later;
      }
      if (!left.length) why = '';
      await pickUp(8, me);
      return { dug, ...(refused ? { refused, rule: 'esse bloco não se quebra no survival' } : {}), ...(why ? { problem: why } : {}) };
    }, script);
  },
  async collect({ block, count: want }, script) {
    const name = plain(block);
    const types = sources(name);
    if (!types.length) throw new Error(`não conheço o bloco ${name}`);
    const goal = Math.floor(clamp(want, 1, 64, 8));
    return run('coletar', async (me) => {
      // The right tool first: from a chest, or made on the spot. Only then the work.
      const first = bot.registry.blocks[types[0]];
      const kind = /_(log|stem)$/.test(name) ? 'axe' : /pickaxe/.test(first.material || '') ? 'pickaxe' : /shovel/.test(first.material || '') && goal >= 6 ? 'shovel' : '';
      let dug = 0;
      let tried = -8;
      const tooled = async () => {  // also when the last one breaks halfway; with nothing to make it from, asked again only some blocks later
        if (!kind || bestOf(kind) || bot.game.gameMode !== 'survival' || dug - tried < (canMake(kind) ? 2 : 8)) return;
        tried = dug;
        await ops.gear({ tools: [kind] }, me).catch(() => check(me));
      };
      const home_ = readHouse();
      const rock = /^(stone|cobblestone|deepslate|cobbled_deepslate|granite|diorite|andesite|tuff)$|_ore$/.test(name) && !inNether();
      const up = bot.entity.position.y;
      const ground = NATURAL.has(name) && first.boundingBox === 'block' && !/^(cactus|bamboo|melon|pumpkin|ancient_debris)$/.test(name);
      // Of the ground, only bumps and slopes, and away from where the two of them live: never a hole.
      const leavesHole = (p) => ground && (cellarOf(p) || (crust(p) && (ringed([p]) > 0.5 || inVillage(p))));
      const down = rock && goal >= 4 && (!mine.pit || up > mine.pit.y - 5) && await intoMine(me).catch(() => { check(me); return false; });
      const low = down ? Math.floor(bot.entity.position.y) : -Infinity;  // the walls, never the floor of her own way
      let got = 0;
      const had = count(name);
      const bad = new Set();
      while (got < goal) {
        check(me);
        await tooled();
        const spot = bot.findBlocks({ matching: types, maxDistance: RANGE, count: ground ? 8192 : 512 }).find((p) => !bad.has(key(p)) && p.y >= low && exposed(p) && !/_log$/.test(bot.blockAt(p.offset(0, -1, 0))?.name || '') && mayDig(bot.blockAt(p)) && !zoneOf(p, home_) && !leavesHole(p) && !(/_log$/.test(name) && (owns(bot.blockAt(p)) || nextDoor(p, 1))));
        if (!spot || bad.size > 12) return { got, dug, of: goal, problem: `não acho mais ${name} exposto que dê para alcançar`, hint: rock ? 'está enterrado: use mine_trip' : ground ? 'perto das casas não se tira chão: ande uns 60 blocos para fora e colete lá, em barranco ou praia' : 'ande para outro lado e tente de novo' };
        try { await dig(bot.blockAt(spot)); dug++; } catch (e) { check(me); bad.add(key(spot)); continue; }
        await pickUp(6, me);
        if (/_(log|stem)$/.test(name)) await sweep(me);  // no dirt left behind at every tree
        got = Math.max(0, count(name) - had) || (sources(name).length && !bot.registry.itemsByName[name] ? dug : 0);
        if (!got && dug >= goal) break;  // it drops something else (ores, grass): the blocks dug are what counts
        me.progress = `${got || dug}/${goal}`;
      }
      await pickUp(12, me);
      if (down) await outOfMine(me);
      return { got: Math.max(0, count(name) - had), dug, of: goal, left_on_ground: left(12), inventory: ops.inventory().items };
    }, script);
  },
  async pick_up({ radius }, script) { return run('pegar itens', async (me) => ({ picked: await pickUp(clamp(radius, 1, 24, 12), me) }), script); },
  async fight(_, script) {
    return run('lutar', async (me) => {
      const beaten = {};
      const skip = new Set();
      for (;;) {
        check(me);
        if (bot.health <= HURT) { await retreat(); return { beaten, note: 'vida baixa: recuei', health: Math.round(bot.health), food: bot.food }; }
        const mob = bot.nearestEntity((e) => hostile(e) && !NOT_WORTH_FIGHTING.has(e.name) && !skip.has(e.id) && e.position.distanceTo(bot.entity.position) <= 20);
        if (!mob) return { beaten, note: 'nenhum mob hostil por perto' };
        if (await strike(mob, 20000, me)) { beaten[mob.name] = (beaten[mob.name] || 0) + 1; me.progress = JSON.stringify(beaten); } else skip.add(mob.id);
      }
    }, script);
  },
  async attack({ name }, script) {
    const target = player(name);
    return run('atacar', async (me) => ({ target: plain(name), down: await strike(target, 45000, me) }), script);
  },
  async hunt({ animal, count: want }, script) {
    const only = animal ? plain(animal) : null;
    if (only && !ANIMALS.has(only)) throw new Error(`só caço: ${[...ANIMALS].join(', ')}`);
    const goal = Math.floor(clamp(want, 1, 10, 1));
    return run('caçar', async (me) => {
      let got = 0;
      const skip = new Set();
      while (got < goal) {
        check(me);
        const near_ = (e) => (only ? e.name === only : ANIMALS.has(e.name)) && !skip.has(e.id) && e.position.distanceTo(bot.entity.position) <= RANGE;
        // Loose ones first; a pen or a pet only when there is nothing else.
        const kept = (e) => !!(e.getCustomName && e.getCustomName()) || !!bot.findBlock({ point: e.position, maxDistance: 7, matching: (b) => /_fence(_gate)?$/.test(b.name) });
        const prey = bot.nearestEntity((e) => near_(e) && !kept(e)) || bot.nearestEntity(near_);
        if (!prey) return { got, of: goal, problem: 'não vejo mais animal por perto' };
        if (await strike(prey, 25000, me)) { got++; await sleep(600); await pickUp(8, me); } else skip.add(prey.id);
      }
      return { got, of: goal };
    }, script);
  },
  async eat({ item }) { return { ate: await eat(item), food: bot.food }; },
  async chest({ x, y, z, put, take }, script) {
    const block = myContainer({ x, y, z }, /^(trapped_)?chest$|^barrel$/);
    return run('baú', async () => {
      await near(block.position);
      const box = await bot.openContainer(block);
      const problems = [];
      try {
        for (const [list, move, from] of [[put, 'deposit', () => bot.inventory.items()], [take, 'withdraw', () => box.containerItems()]]) {
          for (const w of (Array.isArray(list) ? list : []).slice(0, 27)) {
            const have = (move === 'deposit' ? box.items() : from()).filter((i) => idOf(i) === plain(w.item));
            const n = Math.min(have.reduce((s, i) => s + i.count, 0), Math.floor(clamp(w.count, 1, 2304, 64)));
            if (!n) { problems.push(`sem ${plain(w.item)}`); continue; }
            try {
              if (idOf(have[0]) === have[0].name) await box[move](have[0].type, null, n);
              else for (let i = 0, left = n; i < have.length && left > 0; left -= have[i++].count) await click(have[i].slot, 0, 1);  // whole stacks
            } catch (e) { problems.push(`${plain(w.item)}: ${e.message}`); }
          }
        }
        return { contents: noteChest(block.position, box), ...(problems.length ? { problems } : {}) };
      } finally { noteChest(block.position, box); box.close(); }
    }, script);
  },
  async store({ keep }, script) {
    return run('guardar', async (me) => {
      if (Array.isArray(keep) && keep.length > 12) throw new Error('keep com no máximo 12 itens: a ideia é esvaziar');
      const stay = new Set((Array.isArray(keep) ? keep : []).map(plain));
      if (mine.design && !mine.design.done) for (const l of mine.design.legend || []) stay.add(plain(l.block));
      const best = new Set([...Object.keys(COST), ...Object.keys(ARMOR), 'shield'].map((k) => bestOf(k)?.slot));
      const some = { torch: 64, coal: 64, charcoal: 64, stick: 64, dirt: 64, cobblestone: 64 };  // one stack each on her
      const kept = {};
      let meals = 0;
      const surplus = (i) => {
        const id = idOf(i);
        if (edible(i) && !stay.has(id)) { meals += i.count; return meals - i.count >= 24; }  // the rest is stock for the chest
        if (best.has(i.slot) || stay.has(id) || (id === i.name && bot.registry.foodsByName[id] && !BAD_FOOD.has(id)) || /_bed$|bucket$|bundle$|_boat$|^crafting_table$|^iron_ingot$|^diamond$/.test(id)) return false;
        if (some[id] && !kept[id]) { kept[id] = true; return false; }
        return true;
      };
      await emptyBundles(me);
      const put = bot.inventory.items().filter(surplus);
      if (!put.length) return { note: 'nada sobrando para guardar', free_slots: bot.inventory.emptySlotCount() };
      const at = bot.entity.position;
      const chests = myChests(64).map((c) => c.p);
      const stored = {};
      const fill = async (p) => {
        await near(p);
        const box = await bot.openContainer(bot.blockAt(p));
        try {
          for (const i of [...put]) {
            check(me);
            if (!box.slots.slice(0, box.inventoryStart).some((s) => !s)) return;
            const there = slotsOf(box).find((s) => s && s.type === i.type && s.count === i.count && idOf(s) === idOf(i));
            put.splice(put.indexOf(i), 1);
            if (!there) continue;
            await click(there.slot, 0, 1);
            stored[idOf(i)] = (stored[idOf(i)] || 0) + i.count;
          }
        } finally { noteChest(p, box); box.close(); await sleep(200); }
      };
      let where = null;
      for (const p of chests) { if (!put.length) break; if (!/^chest$|^barrel$/.test(bot.blockAt(p)?.name || '')) continue; try { await fill(p); where = short(p); } catch (e) { check(me); if (!AWAY.test(e.message)) throw e; } }  // one out of reach: the next
      if (put.length) {
        if (!count('chest')) {
          const bed = mine.bed && new Vec3(mine.bed.x, mine.bed.y, mine.bed.z);
          if (bed && bed.distanceTo(bot.entity.position) < 64) await travel(bed.x, bed.y, bed.z, me);  // the chest goes at home, by the bed
          if (woodLeft() < 8) {
            if (!bot.inventory.emptySlotCount()) { const least = [...put].sort((a, b) => a.count - b.count)[0]; put.splice(put.indexOf(least), 1); await bot.tossStack(least); }
            for (const n of ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak', 'cherry', 'mangrove', 'pale_oak'].flatMap((k) => [`${k}_planks`, `${k}_log`])) {
              if (woodLeft() >= 8) break;
              if (inChests(n, 64)) await bring({ [n]: count(n) + Math.min(inChests(n, 64), /_log$/.test(n) ? 2 : 8) }, me);
            }
          }
          if (woodLeft() < 8) throw new Error('os baús estão cheios e não há madeira para mais um (8 tábuas)');
          const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 });
          if (table) await near(table.position);
          if (bot.inventory.emptySlotCount() < 2) {  // the chest itself needs a slot, and so may the table: two small stacks wait on the ground meanwhile
            for (const least of [...put].filter((i) => !/_(planks|log|stem)$/.test(i.name)).sort((a, b) => a.count - b.count).slice(0, 2)) { put.splice(put.indexOf(least), 1); await bot.tossStack(least); }
          }
          await ops.craft({ item: 'chest', count: 1 }, me);
        }
        const c = bot.entity.position.floored();
        const h = readHouse();
        const row = h && h.door.distanceTo(c) < 40 ? (await putChest(h, null, me)).at : null;  // at home it goes in the row, on whatever storey has room
        const p = row ? new Vec3(row.x, row.y, row.z) : SIDEWAYS.flatMap((d) => [c.plus(d), c.plus(d.scaled(2))]).find((q) => empty(bot.blockAt(q)) && !wet(q) && !empty(bot.blockAt(q.offset(0, -1, 0))) && empty(bot.blockAt(q.offset(0, 1, 0))));
        if (!p || (!row && !(await place('chest', p)))) throw new Error('sem lugar para o baú aqui');
        await fill(p);
        await pickUp(8, me);
        where = short(p);
        ops.mark_place({ name: `baú ${where.x} ${where.z}`, ...where });
      }
      return { stored, chest: where, ...(put.length ? { did_not_fit: put.length } : {}), free_slots: bot.inventory.emptySlotCount() };
    }, script);
  },
  async smelt({ x, y, z, item, fuel, count: want }, script) {
    const block = myContainer({ x, y, z }, /^(furnace|smoker|blast_furnace)$/);
    const burn = itemNamed(fuel);
    const lasts_ = burn ? count(burn.name) * (FUEL[burn.name] || (/_(log|planks|wood)$/.test(burn.name) ? 1.5 : 0.5)) : 0;
    const n = Math.min(count(item), Math.floor(clamp(want, 1, 20, 8)), Math.max(1, Math.floor(lasts_)));  // never more than the fuel does
    if (!n) throw new Error(`você não tem ${plain(item)}`);
    if (!burn) throw new Error(`você não tem ${plain(fuel)} para queimar`);
    return run('fornalha', async (me) => {
      await near(block.position);
      const f = await bot.openFurnace(block);
      try {
        const done = f.outputItem();
        if (done) await f.takeOutput();
        const each = FUEL[burn.name] || (/_(log|planks|wood)$/.test(burn.name) ? 1.5 : 0.5);
        await f.putFuel(burn.type, null, Math.min(count(burn.name), Math.ceil(n / each)));
        await f.putInput(itemNamed(item).type, null, n);
        if (n > 3 && !RAW[plain(item)]) {  // a long one goes on by itself: nobody stands there for minutes
          mine.oven = { ...short(block.position), dimension: plain(bot.game.dimension), ready: Date.now() + n * 10500 };
          save();
          return { ...(done ? { collected: { item: done.name, count: done.count } } : {}), left_in: n, ready_in_seconds: Math.round(n * 10.5), note: 'fica assando sozinha: vá fazer outra coisa, a rotina recolhe quando estiver pronta' };
        }
        const until = Date.now() + n * 10500 + 5000;
        while (Date.now() < until && (f.outputItem()?.count || 0) < n) { check(me); await sleep(1000); }
        const out = f.outputItem();
        if (!out) return { made: 0, problem: 'não saiu nada: combustível ou item errado' };
        const made = { item: out.name, count: out.count };
        await f.takeOutput();
        return { made };
      } finally { f.close(); }
    }, script, 5 * 60 * 1000);
  },
  // Right-click on a block of hers and work its menu: Slimefun machines and multiblocks, SfBlocks, dispensers, hoppers...
  async use_block({ x, y, z, item, actions }, script) {
    const at = new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z));
    const block = bot.blockAt(at);
    if (!block || empty(block)) throw new Error('não tem bloco aí');
    return run('usar máquina', async (me) => {
      await near(at);
      if (item) { const it = itemNamed(item); if (!it) throw new Error(`você não tem ${plain(item)}`); await bot.equip(it, 'hand'); } else await bot.unequip('hand').catch(() => {});
      const said = [];
      const hear = (text, position) => { if (position === 'system') said.push(String(text).slice(0, 150)); };
      bot.on('messagestr', hear);
      try {
        if (/_(hoe|axe|shovel)$/.test(plain(item))) await useTool(block); else await bot.activateBlock(block);
        for (let i = 0; i < 15 && !bot.currentWindow; i++) await sleep(100);
        const w = bot.currentWindow;
        if (!w) { await sleep(500); return { menu: false, server_said: said.slice(0, 3) }; }
        const problems = [];
        let took = 0;
        for (const a of (Array.isArray(actions) ? actions : []).slice(0, 40)) {
          check(me);
          if (bot.currentWindow !== w) { problems.push('o menu fechou'); break; }
          try {
            if (a.put) {
              const from = w.slots.slice(w.inventoryStart).find((i) => i && idOf(i) === plain(a.put));
              if (!from) throw new Error(`sem ${plain(a.put)}`);
              const to = Math.floor(+a.slot);
              if (!(to >= 0 && to < w.inventoryStart)) throw new Error('slot inválido');
              const n = Math.min(from.count, Math.floor(clamp(a.count, 1, 64, 1)));
              const source = from.slot;
              await click(source);
              if (n === from.count) await click(to); else for (let i = 0; i < n; i++) await click(to, 1);
              if (w.selectedItem) await click(source);
            } else if (a.take !== undefined) {
              const k = Math.floor(clamp(a.take, 0, w.inventoryStart - 1, 0));
              if (!w.slots[k]) throw new Error(`o slot ${k} está vazio: não há nada para tirar`);
              await click(k, 0, 1);
              took++;
            }
            else if (a.click !== undefined) await click(Math.floor(clamp(a.click, 0, w.inventoryStart - 1, 0)), 0, a.shift ? 1 : 0);
            else if (a.wait && /^(furnace|smoker|blast_furnace)$/.test(block.name)) {  // nobody stands watching an oven: her body comes back for it
              const n = w.slots[0]?.count || 0;
              if (n) { mine.oven = { ...short(at), dimension: plain(bot.game.dimension), ready: Date.now() + n * 10500 }; save(); }
              problems.push(n ? `não espere aqui: ${n} assando, o seu corpo volta sozinho para tirar em ${Math.ceil(n * 10.5 / 60)} min. Vá fazer outra coisa` : 'a fornalha não tem nada para assar');
              break;
            } else if (a.wait) await sleep(clamp(a.wait, 0, 15000, 0));
            await sleep(150);
          } catch (e) { check(me); problems.push(String(e.message).slice(0, 100)); }
        }
        await sleep(400);
        const slots = [];
        for (let i = 0; i < w.inventoryStart; i++) { const s = w.slots[i]; if (s && !/glass_pane$/.test(s.name)) slots.push({ slot: i, item: idOf(s), count: s.count, ...(label(s) ? { name: label(s) } : {}) }); }
        return { menu: true, slots: slots.slice(0, 60), size: w.inventoryStart, ...(problems.length && !took && actions.every((a) => a.take !== undefined) ? { changed_something: false } : {}), ...(problems.length ? { problems } : {}), ...(said.length ? { server_said: said.slice(0, 3) } : {}) };
      } finally {
        bot.removeListener('messagestr', hear);
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
      }
    }, script);
  },
  async use_item({ item }) {
    const it = itemNamed(item);
    if (!it) throw new Error(`você não tem ${plain(item)}`);
    if (UNSAFE.test(it.name)) throw new Error('esse item não');
    const [had, health, food] = [count(idOf(it)), bot.health, bot.food];
    await bot.equip(it, 'hand');
    if (/potion$|^milk_bucket$|^honey_bottle$/.test(it.name) && !/splash|lingering/.test(it.name)) await bot.consume();
    else { bot.activateItem(); await sleep(1500); bot.deactivateItem(); }
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
    const changed = count(idOf(it)) !== had || bot.health !== health || bot.food !== food;
    return { used: idOf(it), changed_something: changed, health: Math.round(bot.health) };
  },
  // Her only bucket: water, poured only where it cannot run, so it never floods anything.
  async water({ x, y, z, action, flow }, script) {
    const p = new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z));
    const pour = action !== 'fill';
    const wet = (q) => { const b = bot.blockAt(q); return b?.name === 'water' && Number(b.getProperties().level) === 0; };
    return run(pour ? 'pôr água' : 'encher o balde', async (me) => {
      if (bot.game.dimension.includes('nether')) throw new Error('no Nether a água some');
      const bucket = itemNamed(pour ? 'water_bucket' : 'bucket');
      if (!bucket) throw new Error(pour ? 'você não tem water_bucket' : 'você não tem balde vazio (bucket: 3 iron_ingot ou 3 copper_ingot)');
      await near(p, 2);
      if (reach(p) > 2.9) await walk(new goals.GoalNear(p.x, p.y + 1, p.z, 2), 10000).catch(() => check(me));  // the inside of the hole shows only from close by
      check(me);
      if (pour) {
        if (wet(p)) return { poured: false, note: 'já tem água aí' };
        if (!/air$/.test(bot.blockAt(p)?.name || '') && !(flow && script && bot.blockAt(p)?.name === 'water')) throw new Error(`aí tem ${bot.blockAt(p)?.name}: antes cave esse bloco com dig, no nível do chão`);
        const open = Object.entries(SIDES).filter(([side]) => side !== 'up').filter(([, f]) => bot.blockAt(p.plus(f))?.boundingBox !== 'block' && !wet(p.plus(f))).map(([side]) => side);
        if (open.length && !(flow && script)) throw new Error(`a água ia escorrer: falta bloco em ${open.join(', ')} do buraco`);
      } else {
        if (!wet(p)) throw new Error('aí não tem fonte de água (só água parada enche o balde)');
        if (mine.farms.some((f) => p.y === f.y && p.x === f.x && p.z === f.z)) throw new Error('essa é a água da sua horta: sem ela a terra seca. Encha em outra fonte');
      }
      const feet = bot.entity.position.floored();
      if (feet.x === p.x && feet.z === p.z) await walk(new goals.GoalInvert(new goals.GoalNear(p.x, p.y + 1, p.z, 1)), 6000);
      await bot.equip(bucket, 'hand');
      const filled = count('water_bucket');
      const done = () => (pour ? wet(p) : count('water_bucket') > filled);
      // Look at a wall of the hole from inside, or at the water itself.
      const aims = pour ? [...SIDEWAYS, SIDES.down].map((f) => p.offset(0.5 + f.x * 0.49, f.y ? 0.02 : 0.7, 0.5 + f.z * 0.49)) : [p.offset(0.5, 0.85, 0.5)];
      for (const aim of aims) {
        check(me);
        await bot.lookAt(aim, true);
        await sleep(150);
        if (pour) {
          // A plant on the way takes the water, and mineflayer does not see it: it goes first.
          const eye = bot.entity.position.offset(0, 1.62, 0);
          const way = aim.minus(eye);
          let plant = null;
          for (let d = 0; d < 1 && !plant; d += 0.02) { const b = bot.blockAt(eye.plus(way.scaled(d))); if (b && !b.position.equals(p) && !b.name.endsWith('air') && b.name !== 'water' && b.boundingBox === 'empty') plant = b; }
          if (plant) { await bot.dig(plant, true).catch(() => check(me)); await bot.equip(itemNamed('water_bucket'), 'hand'); await bot.lookAt(aim, true); await sleep(150); }
          const hit = bot.blockAtCursor(4.5);
          const f = hit && [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][hit.face];
          if (!f || !hit.position.offset(...f).equals(p)) continue;
        }
        bot.activateItem();
        for (let i = 0; i < 10 && !done(); i++) await sleep(100);
        if (done()) {
          if (pour) own(bot.blockAt(p)); else disown(p);
          return pour ? { poured: true, at: { x: p.x, y: p.y, z: p.z } } : { filled: true };
        }
      }
      throw new Error('não consegui mirar daqui: chegue mais perto por outro lado');
    }, script);
  },
  vanilla_recipe({ item }) {
    const type = bot.registry.itemsByName[plain(item)];
    if (!type) throw new Error(`não conheço ${plain(item)}`);
    const name = (id) => bot.registry.items[id]?.name;
    return {
      recipes: bot.recipesAll(type.id, null, true).slice(0, 3).map((r) => ({
        needs: Object.fromEntries(r.delta.filter((d) => d.count < 0).map((d) => [name(d.id), -d.count])), makes: r.result.count, table: r.requiresTable,
      })),
    };
  },
  async plant({ seed, boxes }, script) {
    const name = plain(seed);
    const till = /_seeds$|^carrot$|^potato$/.test(name);
    if (!till && !/_sapling$|^sugar_cane$/.test(name)) throw new Error('isso não se planta');
    const todo = cells(boxes);
    const tree = /_sapling$/.test(name);
    // A tree needs room: 4 free blocks to the next one and to a building. Dark oak is the one that grows from 2x2.
    const crowded = (p) => {
      for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = 0; y <= 4; y++) {
        const b = bot.blockAt(p.offset(x, y + 1, z));
        if (!b || empty(b)) continue;
        if (/_sapling$/.test(b.name) ? !(name === 'dark_oak_sapling' && b.name === name && Math.abs(x) < 2 && Math.abs(z) < 2) : /_(log|stem)$/.test(b.name) || (b.boundingBox === 'block' && !NATURAL.has(b.name) && !b.name.endsWith('_leaves'))) return b.name;
      }
      return null;
    };
    const home_ = readHouse(todo[0]);
    const close = todo.filter((p) => footprint(p, 1, home_) === 'casa');
    if (close.length) throw new Error(`${close.length} desses lugares são da casa ou encostam na parede dela: deixe 1 bloco livre em volta (build_farm acha o lugar)`);
    return run('plantar', async (me) => {
      let planted = 0;
      let why = '';
      const tight = [];
      for (const p of todo) {
        check(me);
        if (tree) { const by = crowded(p); if (by) { tight.push(`${key(p)} (perto de ${by})`); continue; } }
        if (!count(name)) { why = `acabou ${name}`; break; }
        try {
          const above = bot.blockAt(p.offset(0, 1, 0));
          if (above && !above.name.endsWith('air')) { if (empty(above) && mayDig(above)) await dig(above); else continue; }
          await near(p);
          if (till && bot.blockAt(p).name !== 'farmland') {
            const hoe = bot.inventory.items().find((i) => /_hoe$/.test(i.name));
            if (!hoe) throw new Error('você precisa de uma enxada (hoe)');
            if (!/^(dirt|grass_block)$/.test(bot.blockAt(p).name)) throw new Error('só dá para arar terra ou grama');
            await bot.equip(hoe, 'hand');
            await useTool(bot.blockAt(p));
            await sleep(300);
            if (bot.blockAt(p).name !== 'farmland') throw new Error('a enxada não arou');
          }
          await bot.equip(itemNamed(name), 'hand');
          placing = true;
          try { await bot.placeBlock(bot.blockAt(p), new Vec3(0, 1, 0)); } finally { placing = false; }
          planted++;
          me.progress = `${planted}/${todo.length}`;
        } catch (e) { check(me); why = e.message; if (/enxada/.test(why)) break; }
      }
      return { planted, of: todo.length, ...(tight.length ? { too_close: tight.slice(0, 6), rule: 'muda precisa de 4 blocos livres até outra árvore e até construção' } : {}), ...(why ? { problem: why } : {}) };
    }, script);
  },
  async harvest(_, script) {
    return run('colher', async (me) => {
      if (mine.blasts?.holes.some(([x, , z]) => farmsHere().some((f) => Math.hypot(f.x - x, f.z - z) < 16))) await mendGround(me).catch(() => check(me));  // the ground first, or the farm hangs over a hole
      if (!farmsHere().some((f) => away2(f) <= NEARBY)) return reap(me);
      const all = await eachFarm(me, () => reap(me));
      const sum = (k) => all.reduce((n, r) => n + (r[k] || 0), 0);
      const bare = all.map((r) => r.bare_spots).filter(Boolean);
      return { harvested: sum('harvested'), ...(sum('replanted') ? { replanted: sum('replanted') } : {}), farms: all.length, ...(bare.length ? { bare_spots: bare.join('; ') } : {}), still_growing: all.reduce((n, r) => Math.max(n, r.still_growing || 0), 0), note: sum('harvested') ? 'replantei o que deu' : all.map((r) => r.note || r.problem).find(Boolean) };
    }, script);
  },
  // The other AI's call, never a tool of the model: her body goes along at once, and nothing but an order to stop takes it off.
  async escort({ name }) {
    if (!bot.players[name]) throw new Error(`${plain(name)} não está no jogo`);
    if (fetching()) {
      if (job.name === 'ajudar' || job.left) return { busy: job.name };
      await halt(`parei para ir junto com ${plain(name)}`);  // still getting ready for her own: his call comes first, or each would wait for the other
    }
    send({ event: 'auto', name: 'ajudar' });
    run('ajudar', (me) => helpOut(name, me), null, 40 * 60 * 1000, `parei para ir junto com ${plain(name)}`, true).then((r) => { if (!r.running) send({ event: 'job', name: 'ajudar', result: r }); }, (e) => send({ event: 'job', name: 'ajudar', result: { ok: false, error: e.message } }));
    return { coming: true };
  },
  escort_end() { escortOver = true; return {}; },
  async open_grave() { return run('lápide', async (me) => ({ ...(await openGrave(me)), inventory: ops.inventory().items })); },
  async craft({ item, count: want }, script) {
    const name = plain(item);
    const type = bot.registry.itemsByName[name];
    if (!type) throw new Error(`não conheço o item ${name}`);
    return run('craftar', async (me) => {
      let n = Math.floor(clamp(want, 1, 256, 1));
      let table = null;
      const had = count(name);
      const took = (await bring({ [name]: had + n }, me))[name] || 0;  // already made, in a chest of hers
      if (took >= n) return { made: took, from_chest: true, note: 'já tinha no seu baú: peguei de lá em vez de fabricar' };
      n -= took;
      const red = IN_COPPER[name];
      if (red && count('iron_ingot') + inChests('iron_ingot', 64) < red.iron * Math.ceil(n / red.makes)) {  // short of iron: copper does
        const made = await inCopper(name, n, me).catch((e) => { check(me); if (/não deu resultado/.test(e.message)) return 0; throw e; });
        if (made) return { made: made + took, of_copper: true };
      }
      if (!bot.recipesFor(type.id, null, n, true)[0]) {  // the materials, if her chests complete a recipe
        for (const r of bot.recipesAll(type.id, null, true)) {
          const need = {};
          for (const d of r.delta) if (d.count < 0) need[bot.registry.items[d.id].name] = -d.count * Math.ceil(n / r.result.count);
          if (Object.entries(need).every(([k, c]) => count(k) + inChests(k, 64) + (bundled()[k] || 0) >= c)) { await bring(need, me); break; }
        }
      }
      let recipe = bot.recipesFor(type.id, null, n, null)[0];
      if (!recipe) {
        table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 24 });
        if (!table && name !== 'crafting_table' && bot.recipesAll(type.id, null, true).length && !bot.recipesAll(type.id, null, false).length) table = await bench(me);
        if (table) { await near(table.position); recipe = bot.recipesFor(type.id, null, n, table)[0]; }
      }
      if (!recipe) throw new Error(`faltam materiais para ${n} ${name}${table ? '' : ', ou uma crafting table por perto'}${took ? ` (peguei ${took} no baú)` : ''}`);
      await bot._syncWindow(bot.inventory);
      const before = count(name);
      let w = bot.inventory;
      if (table) {
        await bot.activateBlock(table);
        for (let i = 0; i < 30 && !bot.currentWindow; i++) await sleep(100);
        w = bot.currentWindow;
        if (!w || !w.type.startsWith('minecraft:crafting')) throw new Error('a crafting table não abriu');
      }
      try {
        const many = Math.ceil(n / recipe.result.count);
        for (let i = 0; i < many; i++) { check(me); me.progress = `${i}/${many}`; await craftOnce(recipe, w, table ? 3 : 2); }
      } finally {
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
        await bot._syncWindow(bot.inventory);
      }
      if (count(name) <= before) throw new Error(bot.inventory.emptySlotCount() < 2 ? 'não coube: inventário cheio, guarde coisas num baú' : 'o craft não saiu; tente de novo');
      return { made: count(name) - before + took, ...(took ? { from_chest: took } : {}) };
    }, script);
  },
  block_at({ x, y, z }) {
    const v = bot.blockAt(new Vec3(Math.floor(+x), Math.floor(+y), Math.floor(+z)));
    return { block: v ? v.name : null, mine: !!v && v.boundingBox === 'block' && mayDig(v) };
  },
  async script({ code }) {
    const src = String(code || '');
    if (!src.trim() || src.length > 8000) throw new Error('script vazio ou com mais de 8000 caracteres');
    return run('script', (me) => runScript(src, me), null, SCRIPT_LIMIT);
  },
  async home_bed({ x, y, z }) {
    if (!bot.inventory.items().some((i) => /_bed$/.test(i.name))) throw new Error('você não tem cama');
    if (bot.game.dimension !== 'overworld') throw new Error('fora do overworld a cama explode');
    return run('pôr a cama', async (me) => {
      await travel(+x, +y, +z, me);
      const foot = await layBed();
      mine.bed = short(foot);
      save();
      return { home_bed: mine.bed };
    });
  },
  async sleep(_, script) {
    if (bot.game.dimension !== 'overworld') throw new Error('fora do overworld a cama explode');
    if (bot.time.timeOfDay < 12542 && !bot.thunderState) throw new Error(`ainda é dia: anoitece em ${Math.ceil((12542 - bot.time.timeOfDay) / 1200)} min`);
    const spare = bot.inventory.items().some((i) => /_bed$/.test(i.name));
    if (!mine.bed && !spare) throw new Error('você não tem cama');
    return run('dormir', async (me) => {
      const far = mine.bed ? Math.hypot(mine.bed.x - bot.entity.position.x, mine.bed.z - bot.entity.position.z) : Infinity;
      if (mine.bed && (far < 150 || !spare)) {
        const p = new Vec3(mine.bed.x, mine.bed.y, mine.bed.z);
        await travel(p.x, p.y, p.z, me);
        if (!/_bed$/.test(bot.blockAt(p)?.name || '')) { mine.bed = null; save(); throw new Error('a sua cama de casa sumiu'); }
        await lie(p, me);
        return { slept: true, at: 'casa' };
      }
      const foot = await layBed();
      try { await lie(foot, me); } finally {
        if (bot && ready) {
          const b = bot.blockAt(foot);
          if (b && /_bed$/.test(b.name)) await dig(b).catch(() => {});
          await sleep(500);
          await pickUp(6, { started: Date.now(), limit: 20000 }).catch(() => {});
        }
      }
      return { slept: true };
    }, script, 11 * 60 * 1000, 'parei para dormir');
  },
  async equip({ item }) {
    const it = itemNamed(item);
    if (!it && [5, 6, 7, 8, 45].some((s) => bot.inventory.slots[s]?.name === plain(item))) return { already_on: plain(item) };
    if (!it) throw new Error(`você não tem ${plain(item)}`);
    const slot = /_helmet$/.test(it.name) ? 'head' : /_chestplate$|^elytra$/.test(it.name) ? 'torso' : /_leggings$/.test(it.name) ? 'legs' : /_boots$/.test(it.name) ? 'feet' : it.name === 'shield' ? 'off-hand' : 'hand';
    await bot.equip(it, slot);
    return { [slot]: it.name };
  },
  async give({ name, item, count: want }, script) {
    const it = itemNamed(item);
    if (!it) throw new Error(`você não tem ${plain(item)}`);
    const n = Math.min(count(item), Math.floor(clamp(want, 1, 2304, 1)));
    return run('entregar', async () => {
      const e = player(name);
      await walk(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2));
      await bot.lookAt(e.position, true);  // at the feet: a thrown thing cannot be picked up for 2 s, so it has to lie there
      await sleep(300);  // the throw goes where the server last saw her look
      await bot.toss(it.type, null, n);
      return { gave: n, item: it.name, to: plain(name) };
    }, script);
  },
};

// ---- stdin ----
let doing = null;  // the call the running action came from: the same one again goes on with it, it does not start it over
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch (e) { return; }
  if (m.password !== undefined) { password = m.password; return; }
  if (m.op === 'join') { wanted = true; connect(); return; }
  if (m.op === 'leave') { wanted = false; if (bot) { await halt(); if (bot) bot.quit(); } return; }
  if (m.op === 'say') { say(m.args.lines); return; }
  let out;
  try {
    if (!Object.hasOwn(ops, m.op)) throw new Error('não existe');
    if (!ready) throw new Error('você não está no jogo agora');
    if (fetching() && !PASSIVE.has(m.op)) throw new Error(busyWith());
    stayIn(m.op, m.args || {});
    const call = `${m.op} ${JSON.stringify(m.args || {})}`;
    if (doing && doing.job === job && !job.done && !job.cancelled && doing.call === call) out = { ok: true, running: true, progress: job.progress, note: 'já está fazendo exatamente isso, e continua de onde está: use wait, ou termine a resposta' };
    else {
      out = { ok: true, ...(await ops[m.op](m.args || {})) };
      if (out.running && m.op !== 'wait') doing = { call, job };
    }
  } catch (e) { out = { ok: false, error: String((e && e.message) || e).slice(0, 300) }; }
  send({ id: m.id, ...out });
}).on('close', () => process.exit(0));
process.on('unhandledRejection', (e) => send({ event: 'error', reason: String((e && e.message) || e).slice(0, 300) }));
