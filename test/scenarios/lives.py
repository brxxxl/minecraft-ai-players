# Killed in the middle of a fight on the way: the walk ends there, nobody walks on from the bed with nothing on. What she
# kept makes no grave, and at night with nothing on her chest she does not go out.
X, Z = 4200, 400
rcon(f"forceload add {X - 8} {Z - 8} {X + 90} {Z + 8}")
rcon(f"fill {X - 8} -60 {Z - 8} {X + 90} -57 {Z + 8} air")
rcon("difficulty normal"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")


def where():
    s = call("status")
    return s.get("x", 0) - X, s


def die_on_the_way():
    rcon("minecraft:kill @e[type=zombie]")
    rcon(f"minecraft:tp {ME} {X} -60 {Z}"); rcon(f"minecraft:spawnpoint {ME} {X} -60 {Z}")
    rcon(f"minecraft:give {ME} bread 10"); time.sleep(3)
    began = time.time()
    rcon(f"summon minecraft:zombie {X + 24} -60 {Z} {{PersistenceRequired:1b,equipment:{{head:{{id:\"minecraft:stone_button\",count:1}}}},attributes:[{{id:\"minecraft:attack_damage\",base:14d}},{{id:\"minecraft:max_health\",base:200d}}],Health:200f}}")
    r = call("go_to", _t=60, x=X + 80, z=Z)
    if r.get("running"):
        r = call("wait", _t=90)
    rcon("minecraft:kill @e[type=zombie]")
    time.sleep(8)
    return r, *where()


rcon("minecraft:gamerule keep_inventory true")
r, x, s = die_on_the_way()
check("the walk ends with the life it began in", "morreu" in json.dumps(r, ensure_ascii=False), r)
check("and she stays where she woke up", abs(x) < 12, x)
check("what she kept makes no grave", "graves" not in s, s.get("graves"))
rcon("time set 15000"); time.sleep(3)
r = call("go_to", _t=30, x=X + 60, z=Z)
check("at night with nothing on her chest she stays in", r.get("ok") is False and "noite" in r.get("error", ""), r)
r = call("go_to", _t=30, x=X + 6, z=Z)
check("but moves about at home", r.get("ok"), r)
rcon(f"minecraft:give {ME} iron_chestplate"); time.sleep(2)
r = call("go_to", _t=40, x=X + 40, z=Z)
check("with a chestplate she goes", r.get("ok"), r)
rcon("time set day"); rcon(f"minecraft:clear {ME}")

rcon("minecraft:gamerule keep_inventory false")
r, x, s = die_on_the_way()
check("what she lost does", "1 l" in str(s.get("graves")), s.get("graves"))
