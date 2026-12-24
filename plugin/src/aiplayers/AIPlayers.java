package aiplayers;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.papermc.paper.event.player.AsyncChatEvent;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextColor;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * The server's side of the AI players: one HTTP door, the same for every model. It tells what is said in the chat, speaks for the
 * AI players, and runs a command only when it can point at the operator's own chat line that asked for it. It knows nothing of
 * models: that is the connector's work, which runs anywhere. The protocol is in docs/PROTOCOL.md.
 */
public final class AIPlayers extends JavaPlugin implements Listener {
    private static final int KEPT = 500;                // events a connector may have missed
    private static final long ORDER_AGE = 10 * 60_000;  // how long an operator's line stands behind a command
    private static final int BODY_LIMIT = 64 * 1024;
    private static final Pattern NEVER = Pattern.compile("command_block|click_?event|run_command|suggest_command|\\bdata\\s+(modify|remove|merge)\\b", Pattern.CASE_INSENSITIVE);

    private record Event(long id, long time, String type, String player, String message, boolean operator, boolean ai) {}

    private final Gson gson = new Gson();
    private final ArrayDeque<Event> events = new ArrayDeque<>();
    private final Map<String, JsonArray> areas = new ConcurrentHashMap<>();
    private long last;
    private HttpServer http;
    private ExecutorService pool;
    private volatile byte[] token;
    private volatile Set<String> ais = Set.of();
    private volatile Set<String> operators = Set.of();
    private volatile Set<String> blocked = Set.of();
    private volatile String format;
    private volatile long seen;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        last = System.currentTimeMillis();  // ids go on growing over a restart
        getServer().getPluginManager().registerEvents(this, this);
        open();
    }

    @Override
    public void onDisable() {
        close();
    }

    private void open() {
        reloadConfig();
        if (getConfig().getString("token", "").isBlank()) newToken();
        token = getConfig().getString("token", "").getBytes(StandardCharsets.UTF_8);
        ais = lower(getConfig().getStringList("ai-players"));
        operators = lower(getConfig().getStringList("operators"));
        blocked = lower(getConfig().getStringList("blocked-commands"));
        format = getConfig().getString("chat-format", "<[AI] {player}> {message}");
        try {
            http = HttpServer.create(new InetSocketAddress(getConfig().getString("bind", "127.0.0.1"), getConfig().getInt("port", 25580)), 16);
        } catch (IOException e) {
            getLogger().severe("Could not open the door: " + e.getMessage());
            return;
        }
        pool = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "AIPlayers door");
            t.setDaemon(true);
            return t;
        });
        http.setExecutor(pool);
        http.createContext("/v1/", this::serve);
        http.start();
        getLogger().info("The door is open on " + http.getAddress() + ". The token is in plugins/AIPlayers/config.yml");
        if (ais.isEmpty()) getLogger().warning("ai-players is empty in config.yml: no connector can speak yet");
    }

    private void close() {
        if (http != null) http.stop(0);
        if (pool != null) pool.shutdownNow();
        http = null;
    }

    private void newToken() {
        byte[] raw = new byte[32];
        new SecureRandom().nextBytes(raw);
        getConfig().set("token", Base64.getUrlEncoder().withoutPadding().encodeToString(raw));
        saveConfig();
    }

    private static Set<String> lower(List<String> names) {
        Set<String> out = new HashSet<>();
        for (String n : names) out.add(n.toLowerCase(Locale.ROOT));
        return out;
    }

    // ---- what happens in the game ----
    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onChat(AsyncChatEvent e) {
        String name = e.getPlayer().getName();
        if (isAi(name)) return;  // what an AI player says goes through the door
        add("chat", name, PlainTextComponentSerializer.plainText().serialize(e.message()), operators.contains(name.toLowerCase(Locale.ROOT)), false);
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent e) {
        add("join", e.getPlayer().getName(), "", false, isAi(e.getPlayer().getName()));
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent e) {
        add("quit", e.getPlayer().getName(), "", false, isAi(e.getPlayer().getName()));
    }

    private boolean isAi(String name) {
        return ais.contains(name.toLowerCase(Locale.ROOT));
    }

    private void add(String type, String player, String message, boolean operator, boolean ai) {
        synchronized (events) {
            events.addLast(new Event(++last, System.currentTimeMillis(), type, player, message, operator, ai));
            if (events.size() > KEPT) events.removeFirst();
            events.notifyAll();
        }
    }

    // ---- the door ----
    private void serve(HttpExchange x) throws IOException {
        try (x) {
            String auth = x.getRequestHeaders().getFirst("Authorization");
            byte[] given = auth == null || !auth.startsWith("Bearer ") ? new byte[0] : auth.substring(7).getBytes(StandardCharsets.UTF_8);
            if (token.length == 0 || !MessageDigest.isEqual(given, token)) {
                answer(x, 401, error("wrong or missing token"));
                return;
            }
            seen = System.currentTimeMillis();
            try {
                String path = x.getRequestURI().getPath().substring("/v1/".length());
                boolean get = x.getRequestMethod().equals("GET");
                JsonObject out = switch (path) {
                    case "info" -> get ? onMain(this::info) : null;
                    case "events" -> get ? events(query(x)) : null;
                    case "say" -> get ? null : say(body(x));
                    case "command" -> get ? null : command(body(x));
                    case "areas" -> get ? null : areas(body(x));
                    default -> null;
                };
                answer(x, out == null ? 404 : 200, out == null ? error("no such thing: see docs/PROTOCOL.md") : out);
            } catch (IllegalArgumentException | IllegalStateException | ClassCastException | NullPointerException e) {
                answer(x, 400, error("bad request: " + e.getMessage()));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (Exception e) {
                answer(x, 500, error(String.valueOf(e.getMessage())));
            }
        }
    }

    private JsonObject info() {
        JsonObject o = ok();
        o.addProperty("protocol", 1);
        o.addProperty("minecraft", Bukkit.getMinecraftVersion());
        o.addProperty("online_mode", Bukkit.getOnlineMode());
        o.addProperty("port", Bukkit.getPort());
        o.add("operators", gson.toJsonTree(getConfig().getStringList("operators")));
        o.add("ai_players", gson.toJsonTree(getConfig().getStringList("ai-players")));
        o.add("players", gson.toJsonTree(Bukkit.getOnlinePlayers().stream().map(Player::getName).toList()));
        JsonArray plugins = new JsonArray();
        for (var p : Bukkit.getPluginManager().getPlugins()) if (p.isEnabled()) plugins.add(p.getName());
        o.add("plugins", plugins);
        return o;
    }

    /** Waits up to `wait` seconds for something newer than `after`. Without `after`, only says where to start from. */
    private JsonObject events(Map<String, String> q) throws InterruptedException {
        long until = System.currentTimeMillis() + 1000L * Math.clamp(Long.parseLong(q.getOrDefault("wait", "0")), 0, 30);
        JsonArray list = new JsonArray();
        JsonObject o = ok();
        synchronized (events) {
            long after = q.containsKey("after") ? Long.parseLong(q.get("after")) : last;
            while (q.containsKey("after") && last <= after && System.currentTimeMillis() < until) events.wait(Math.max(1, until - System.currentTimeMillis()));
            for (Event e : events) if (e.id > after) list.add(gson.toJsonTree(Map.of("id", e.id, "time", e.time, "type", e.type, "player", e.player, "message", e.message, "operator", e.operator, "ai", e.ai)));
            o.addProperty("last", last);
        }
        o.add("events", list);
        return o;
    }

    private JsonObject say(JsonObject in) {
        String who = mine(in);
        TextColor color = in.has("color") ? TextColor.fromHexString(in.get("color").getAsString()) : null;
        for (JsonElement line : in.getAsJsonArray("lines")) {
            String text = clean(line.getAsString(), 256);
            if (text.isEmpty()) continue;
            String[] around = format.split(Pattern.quote("{message}"), 2);
            Component name = Component.text(around[0].replace("{player}", who), color == null ? NamedTextColor.LIGHT_PURPLE : color);
            Bukkit.getServer().sendMessage(name.append(Component.text(text + (around.length > 1 ? around[1] : ""), NamedTextColor.WHITE)));
            add("chat", who, text, false, true);
        }
        return ok();
    }

    /** Only for a line an operator wrote a short while ago, named by its event id: a connector cannot make one up. */
    private JsonObject command(JsonObject in) throws Exception {
        String who = mine(in);
        String cmd = clean(in.get("command").getAsString(), 300);
        boolean asOperator = in.has("as") && in.get("as").getAsString().equals("operator");
        long id = in.get("event").getAsLong();
        Event order = null;
        synchronized (events) {
            for (Event e : events) if (e.id == id) order = e;
        }
        String why = order == null || !order.operator || !order.type.equals("chat") || System.currentTimeMillis() - order.time > ORDER_AGE
            ? "no operator's line behind it" : refuse(cmd);
        if (why == null) {
            Player boss = Bukkit.getPlayerExact(order.player);
            if (asOperator && boss == null) why = order.player + " is not online";
        }
        getLogger().info(who + " for " + (order == null ? "?" : order.player) + ": " + (why == null ? "ran " : "refused (" + why + ") ") + cmd);
        if (why != null) return error(why);
        String asker = order.player;
        return onMain(() -> {
            StringBuilder said = new StringBuilder();
            Player boss = Bukkit.getPlayerExact(asker);
            if (boss != null) boss.sendMessage(Component.text("[" + who + "] /" + cmd, NamedTextColor.GRAY));
            boolean done;
            if (asOperator) {
                done = boss != null && boss.performCommand(cmd.startsWith("/") ? cmd.substring(1) : cmd);
            } else {
                CommandSender console = Bukkit.createCommandSender(c -> said.append(PlainTextComponentSerializer.plainText().serialize(c)).append('\n'));
                done = Bukkit.dispatchCommand(console, cmd.startsWith("/") ? cmd.substring(1) : cmd);
            }
            JsonObject o = ok();
            o.addProperty("ok", done);
            o.addProperty("output", said.toString().strip());
            return o;
        });
    }

    private static final Pattern RUN = Pattern.compile("\\brun\\s+(.+)$");

    private String refuse(String cmd) {
        if (cmd.isBlank()) return "empty command";
        if (NEVER.matcher(cmd).find()) return "command blocks, clickable text and data changes are blocked";
        String first = cmd.strip().split("\\s+")[0].toLowerCase(Locale.ROOT).replaceFirst("^/+", "");
        if (first.startsWith("c:")) return "speaking for others is blocked";
        String name = first.substring(first.lastIndexOf(':') + 1);
        if (blocked.contains(name) || name.startsWith("e") && blocked.contains(name.substring(1))) return "/" + name + " is blocked";
        if (name.equals("execute")) {
            Matcher m = RUN.matcher(cmd);
            if (m.find()) return refuse(m.group(1));
        }
        return null;
    }

    /** Where this player's houses and farms are, in exchange for the others': neighbours keep off each other's ground. */
    private JsonObject areas(JsonObject in) {
        String who = mine(in);
        areas.put(who, in.getAsJsonArray("boxes"));
        JsonArray others = new JsonArray();
        areas.forEach((name, boxes) -> {
            if (!name.equals(who)) others.addAll(boxes);
        });
        JsonObject o = ok();
        o.add("boxes", others);
        return o;
    }

    private String mine(JsonObject in) {
        String who = in.get("player").getAsString();
        for (String n : getConfig().getStringList("ai-players")) if (n.equalsIgnoreCase(who)) return n;
        throw new IllegalArgumentException(clean(who, 20) + " is not in ai-players");
    }

    // ---- small things ----
    private interface Work<T> {
        T run() throws Exception;
    }

    private <T> T onMain(Work<T> work) throws Exception {
        return Bukkit.getScheduler().callSyncMethod(this, work::run).get(20, TimeUnit.SECONDS);
    }

    private static String clean(String text, int most) {
        String s = text.replaceAll("[\\x00-\\x1f\\x7f\u00a7]", " ").strip();
        return s.length() > most ? s.substring(0, most) : s;
    }

    private static JsonObject ok() {
        JsonObject o = new JsonObject();
        o.addProperty("ok", true);
        return o;
    }

    private static JsonObject error(String why) {
        JsonObject o = new JsonObject();
        o.addProperty("ok", false);
        o.addProperty("error", why);
        return o;
    }

    private static Map<String, String> query(HttpExchange x) {
        Map<String, String> out = new HashMap<>();
        String raw = x.getRequestURI().getRawQuery();
        if (raw != null) for (String part : raw.split("&")) {
            String[] kv = part.split("=", 2);
            if (kv.length == 2) out.put(kv[0], URLDecoder.decode(kv[1], StandardCharsets.UTF_8));
        }
        return out;
    }

    private static JsonObject body(HttpExchange x) throws IOException {
        byte[] raw = x.getRequestBody().readNBytes(BODY_LIMIT + 1);
        if (raw.length > BODY_LIMIT) throw new IllegalArgumentException("too long");
        return JsonParser.parseString(new String(raw, StandardCharsets.UTF_8)).getAsJsonObject();
    }

    private void answer(HttpExchange x, int status, JsonObject out) throws IOException {
        byte[] raw = gson.toJson(out).getBytes(StandardCharsets.UTF_8);
        x.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        x.sendResponseHeaders(status, raw.length);
        x.getResponseBody().write(raw);
    }

    @Override
    public boolean onCommand(CommandSender to, Command command, String label, String[] args) {
        String what = args.length == 0 ? "status" : args[0].toLowerCase(Locale.ROOT);
        switch (what) {
            case "reload" -> {
                close();
                open();
                to.sendMessage("AIPlayers: " + (http == null ? "the door did not open, see the log" : "open on " + http.getAddress()));
            }
            case "token" -> {
                newToken();
                close();
                open();
                to.sendMessage("AIPlayers: new token in plugins/AIPlayers/config.yml; the old one is worth nothing now");
            }
            case "status" -> to.sendMessage("AIPlayers: " + (http == null ? "closed" : "open on " + http.getAddress()) + "; " + ais.size() + " AI players, " + operators.size()
                + " operators; last connector " + (seen == 0 ? "never" : (System.currentTimeMillis() - seen) / 1000 + " s ago"));
            default -> {
                return false;
            }
        }
        return true;
    }
}
