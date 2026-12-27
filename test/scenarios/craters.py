# A creeper goes off beside the farm: the next harvest fills the ground again. And digging with an enchanted pickaxe works.
import re
X, Z = 2300, 700
rcon(f"forceload add {X - 24} {Z - 24} {X + 24} {Z + 24}")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
rcon(f"fill {X - 20} -60 {Z - 20} {X + 20} -55 {Z + 20} air")
rcon(f"fill {X - 20} -63 {Z - 20} {X + 20} -62 {Z + 20} dirt")
rcon(f"fill {X - 20} -61 {Z - 20} {X + 20} -61 {Z + 20} grass_block")
rcon(f"fill {X + 12} -60 {Z + 12} {X + 13} -60 {Z + 13} stone")
for item in ("diamond_pickaxe[enchantments={efficiency:3,unbreaking:2}]", "iron_shovel", "iron_sword", "diamond_hoe", "bread 32", "water_bucket", "wheat_seeds 64", "oak_fence 40", "oak_fence_gate 2", "torch 16", "dirt 64", "dirt 64", "crafting_table"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {X} -60 {Z}")
time.sleep(4)
r = call("dig", _t=40, asked_by="", boxes=[{"x1": X + 12, "y1": -60, "z1": Z + 12, "x2": X + 13, "y2": -60, "z2": Z + 13}])
check("enchanted pickaxe digs", "iterable" not in str(r) and "passed" in rcon(f"execute if block {X + 12} -60 {Z + 12} air"), r)
call("home", action="set", name="casa")
r = call("build_farm", _t=150, x=X, z=Z)
check("farm", r.get("finished") is not False and r.get("ok"), r)
FX, FZ = r["farm"]["center"]["x"], r["farm"]["center"]["z"]


def holes():
    """Cells of the ground that are air, counted by filling them with a marker and taking it out again."""
    n = re.search(r"(\d+)", rcon(f"fill {X - 20} -63 {Z - 20} {X + 20} -61 {Z + 20} light replace air").replace(ME, ""))
    rcon(f"fill {X - 20} -63 {Z - 20} {X + 20} -61 {Z + 20} air replace light")
    return int(n[1]) if n else 0


before = holes()
rcon("difficulty easy")
rcon(f"minecraft:tp {ME} {FX - 9} -60 {FZ - 14}")
rcon(f"summon creeper {FX - 1} -60 {FZ - 9} {{NoAI:1b,ignited:1b,Fuse:30}}")
time.sleep(5)
rcon("difficulty peaceful")
hurt = holes()
check("it left a crater", hurt > before + 8, f"{before} -> {hurt}")
r = call("harvest", _t=150)
after = holes()
check("the crater is closed", after <= before, f"{hurt} -> {after}: {r}")

# Called away halfway, the rest of the hole stays on the list.
import threading
rcon("difficulty easy")
rcon(f"minecraft:tp {ME} {FX - 17} -60 {FZ - 4}")
rcon(f"summon creeper {FX - 9} -60 {FZ - 1} {{NoAI:1b,ignited:1b,Fuse:30}}")
time.sleep(5)
rcon("difficulty peaceful")
hurt = holes()
t = threading.Thread(target=call, args=("harvest",), kwargs={"_t": 100})
t.start()
for _ in range(60):
    if holes() < hurt - 1:
        break
    time.sleep(.3)
call("stop")
t.join()
half = holes()
r = call("harvest", _t=100)
after = holes()
check("closed after an interruption", before < half < hurt and after <= before, f"{hurt} -> {half} -> {after}: {r}")
