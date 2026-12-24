# An endless water source from two buckets.
X, Z = 1500, 500
rcon(f"forceload add {X - 16} {Z - 16} {X + 16} {Z + 16}")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
rcon(f"fill {X - 16} -60 {Z - 16} {X + 16} -55 {Z + 16} air")
rcon(f"fill {X - 16} -61 {Z - 16} {X + 16} -61 {Z + 16} grass_block")
for item in ("iron_shovel", "iron_pickaxe", "bread 8", "water_bucket", "water_bucket", "cobblestone 32"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {X} -60 {Z}")
time.sleep(4)
r = call("water_well", _t=120)
check("made", r.get("ok") and r.get("finished") is not False, r)
