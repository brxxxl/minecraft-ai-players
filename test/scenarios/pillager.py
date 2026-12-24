# A pillager and a skeleton shoot from twelve blocks away: it has to close in and win, not stand there.
X, Z = 1300, 500
rcon(f"forceload add {X - 20} {Z - 20} {X + 30} {Z + 20}")
rcon("difficulty normal"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
for item in ("iron_sword", "shield", "iron_helmet", "iron_chestplate", "bread 10"):
    rcon(f"minecraft:give {ME} {item}")
for mob, weapon in (("pillager", "crossbow"), ("skeleton", "bow")):
    rcon(f"minecraft:effect give {ME} instant_health 1 5"); rcon(f"minecraft:tp {ME} {X} -60 {Z}")
    time.sleep(3)
    rcon(f'summon minecraft:{mob} {X + 12} -60 {Z} {{PersistenceRequired:1b,Tags:["foe"],equipment:{{mainhand:{{id:"minecraft:{weapon}",count:1}},head:{{id:"minecraft:stone_button",count:1}}}}}}')
    began = time.time()
    while time.time() - began < 30 and rcon("execute if entity @e[tag=foe]").startswith("Test passed"):
        time.sleep(0.5)
    check(f"{mob} dead in {time.time() - began:.0f} s", time.time() - began < 15)
    rcon("minecraft:kill @e[tag=foe]")
