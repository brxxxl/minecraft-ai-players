# Chests at home: a house of three storeys with chests all over the ground floor, tidied into rows along the walls; new ones on the storey asked for.
import re
X, Z = 1900, 700
rcon(f"forceload add {X - 16} {Z - 16} {X + 24} {Z + 24}")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
for y in range(-60, -34, 8):
    rcon(f"fill {X - 6} {y} {Z - 6} {X + 16} {y + 7} {Z + 16} air")
rcon(f"minecraft:kill @e[type=item,x={X - 10},y=-64,z={Z - 10},dx=40,dy=40,dz=40]")
rcon(f"fill {X - 6} -61 {Z - 6} {X + 16} -61 {Z + 16} grass_block")
# The shell of it is there already; the player hangs the door, the ladders and the torches, which makes it a house of its own.
for k in range(3):
    y = -61 + 4 * k
    rcon(f"fill {X + 1} {y} {Z + 1} {X + 9} {y} {Z + 9} oak_planks")
    if k:
        rcon(f"setblock {X + 2} {y} {Z + 2} air")
    rcon(f"fill {X + 1} {y + 1} {Z + 1} {X + 9} {y + 3} {Z + 9} oak_planks hollow")
    rcon(f"fill {X + 2} {y + 1} {Z + 2} {X + 8} {y + 3} {Z + 8} air")
    for z, f in ((Z + 2, "south"), (Z + 8, "north")):
        rcon(f"setblock {X + 8} {y + 2} {z} wall_torch[facing={f}]")
    for x in (X + 1, X + 9):
        for z in (Z + 1, Z + 9):
            rcon(f"fill {x} {y + 1} {z} {x} {y + 3} {z} oak_log")
for k in range(5):
    rcon(f"fill {X + k} {-49 + k} {Z + k} {X + 10 - k} {-49 + k} {Z + 10 - k} oak_planks")
rcon(f"fill {X + 5} -60 {Z + 9} {X + 5} -59 {Z + 9} air")
rcon(f"setblock {X + 5} -44 {Z + 5} torch")
for y in range(-60, -52):  # the last rung of each on the other wall, as houses built before have it: the way down used to end there
    rcon(f"setblock {X + 2} {y} {Z + 2} ladder[facing={'west' if y in (-57, -53) else 'east'}]")
for x in (X, X + 10):
    for z in (Z, Z + 10):
        rcon(f"setblock {x} -48 {z} torch")
for item in ("diamond_axe", "diamond_pickaxe", "bread 32", "crafting_table 2", "oak_log 32", "oak_planks 64", "oak_planks 64", "torch 32", "ladder 16", "oak_door 2", "chest 8"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {X + 5} -60 {Z + 12}")
time.sleep(4)
for _ in range(6):
    r = call("build_house", _t=200, x=X, y=-61, z=Z, size=11, floors=3, wood="oak_planks", roof="oak_planks")
    if "pronta" in str(r):
        break
check("house", "pronta" in str(r), r)
r = call("home", action="set", name="casa")


def chests():
    """Every chest in the house, each half on its own: (x, y, z, facing, type)."""
    out = {}
    for c in call("chests")["chests"]:
        for dx, dz in ((0, 0), (1, 0), (0, 1)):  # the player names a double chest by its first half
            x, y, z = c["x"] + dx, c["y"], c["z"] + dz
            face = next((f for f in ("north", "south", "west", "east") if "passed" in rcon(f"execute if block {x} {y} {z} chest[facing={f}]")), None)
            if face:
                out[x, y, z] = (x, y, z, face, "single" if "passed" in rcon(f"execute if block {x} {y} {z} chest[type=single]") else "double")
    return list(out.values())


def held():
    """How many of each marker item lie in the chests, over the whole house, or in the player's hands."""
    n, all_ = {}, chests()
    for kind in ("cobblestone", "wheat_seeds", "iron_ingot", "diamond", "bone", "granite", "redstone", "string"):
        n[kind] = 0
        for x, y, z, *_ in all_:
            got = re.search(r"(\d+) item", rcon(f"execute if items block {x} {y} {z} container.* {kind}"))
            hit = re.search(r"ount: (\d+)", rcon(f"execute if items block {x} {y} {z} container.* {kind}"))
            n[kind] += int((got or hit)[1]) if got or hit else 0
        m = re.search(r"(\d+)", rcon(f"minecraft:clear {ME} {kind} 0").replace(ME, ""))
        n[kind] += int(m[1]) if m else 0
    return n


AWAY = {"north": (0, 1), "south": (0, -1), "west": (1, 0), "east": (-1, 0)}  # from the front to its back


def in_place(c):
    x, y, z, face, _ = c
    bx, bz = x + AWAY[face][0], z + AWAY[face][1]
    return bx in (X + 1, X + 9) or bz in (Z + 1, Z + 9)


r = call("furnish", _t=90, item="chest", floor=2)
check("on storey 2", r.get("floor") == 2 and r["at"]["y"] == -56, r)
r = call("furnish", _t=90, item="chest", floor=3)
check("on storey 3", r.get("floor") == 3 and r["at"]["y"] == -52, r)
r = call("furnish", _t=90, item="chest", floor=2)
check("the pair is a double chest", sum(c[4] == "double" for c in chests()) == 2, chests())
r = call("furnish", _t=20, item="chest", floor=7)
check("no such storey", "andares" in str(r), r)

# All over the ground floor, as they used to be left: in the middle, across the way in, two in a pair that looks at a wall.
rcon(f"minecraft:give {ME} chest 8")
spots = [(X + 5, Z + 5), (X + 4, Z + 5), (X + 6, Z + 3), (X + 5, Z + 7), (X + 7, Z + 6), (X + 3, Z + 7)]
for x, z in spots:
    r = call("script", _t=60, code=f"build({{ item: 'chest', boxes: [{{ x1: {x}, y1: -60, z1: {z} }}] }})")
    print(r)
put = [c for c in chests() if c[1] == -60]
check("left lying about", len(put) >= 5, put)
goods = ["cobblestone 64", "wheat_seeds 64", "iron_ingot 64", "diamond 64", "bone 64", "granite 64", "redstone 64", "string 64"]  # full to the lid: it takes new rows
for n, (x, y, z, *_r) in enumerate(put):
    for slot in range(27):
        kind, k = goods[(slot + n) % len(goods)].split()
        rcon(f"item replace block {x} {y} {z} container.{slot} with {kind} {k}")
rcon(f"minecraft:clear {ME} cobblestone")
before = held()
print(before)
r = call("tidy_chests", _t=600)
check("tidied", r.get("finished"), r)
time.sleep(1)
after = chests()
print(after)
check("all in place", after and all(in_place(c) for c in after), after)
check("on more than one storey", len({c[1] // 4 for c in after}) > 1, after)
check("in pairs", sum(c[4] == "single" for c in after) <= 2, after)
check("nothing lost", held() == before, {"before": before, "after": held()})
check("nothing on the floor", "No entity" in rcon(f"execute as @e[type=item,x={X},y=-61,z={Z},dx=10,dy=14,dz=10] run data get entity @s Item.id") or not rcon(f"execute as @e[type=item,x={X},y=-61,z={Z},dx=10,dy=14,dz=10] run data get entity @s Item.id"), "items on the floor")
r = call("tidy_chests", _t=60)
check("nothing more to do", "já estão" in str(r), r)
r = call("furnish", _t=60, item="crafting_table", floor=2)
check("another piece upstairs", r.get("at", {}).get("y") == -56, r)
rcon(f"forceload remove {X - 16} {Z - 16} {X + 24} {Z + 24}")
