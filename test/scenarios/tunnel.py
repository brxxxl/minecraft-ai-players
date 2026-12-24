# A 3x3 rail tunnel through a hill with ore in it, and its repair after a cave-in.
X, Z = 1700, 500
rcon(f"forceload add {X - 8} {Z - 8} {X + 30} {Z + 8}")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
rcon(f"fill {X - 8} -60 {Z - 8} {X + 30} -47 {Z + 8} air")
rcon(f"fill {X - 8} -61 {Z - 8} {X + 30} -61 {Z + 8} grass_block")
rcon(f"fill {X + 3} -60 {Z - 8} {X + 28} -50 {Z + 8} stone")
rcon(f"setblock {X + 10} -59 {Z + 2} iron_ore")
for item in ("diamond_pickaxe", "iron_shovel", "bread 16", "torch 32", "iron_ingot 30", "gold_ingot 12", "redstone 8", "stick 16", "crafting_table", "oak_planks 16", "cobblestone 32", "minecart"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {X} -60 {Z}")
time.sleep(4)


def block(x, y, z, name):
    return rcon(f"execute if block {X + x} {y} {Z + z} {name}").startswith("Test passed")


r = call("rail_tunnel", _t=200, direction="leste", length=14)
check("dug and railed", r.get("finished"), r)
check("with a powered rail", r.get("powered_rails"), r)
check("took the ore beside it", "iron_ore" in (r.get("ores") or {}), r)
rcon(f"fill {X + 6} -60 {Z} {X + 7} -60 {Z} air")
rcon(f"fill {X + 9} -60 {Z - 1} {X + 10} -58 {Z + 1} gravel")
rcon(f"setblock {X + 12} -61 {Z + 1} air")
time.sleep(1)
r = call("rail_tunnel", _t=120)
check("mended", r.get("mended"), r)
check("rails back", block(6, -60, 0, "rail") and block(7, -60, 0, "rail"))
check("gravel gone", block(9, -59, 1, "air") and block(10, -59, -1, "air"))
check("floor closed", not block(12, -61, 1, "air"))
r = call("rail", _t=60, action="andar")
check("rides it", r.get("rode", 0) > 5, r)
