// Every setting a world can be created with. Locked forever once the world exists.
// Must match SETTINGS in "Server side code/mc-world" (the server validates everything again).

export type Value = boolean | number | string;
export type Settings = Record<string, Value>;

export type Field = { key: string; label: string } & (
  | { type: "bool"; def: boolean }
  | { type: "int"; def: number; min: number; max: number }
  | { type: "choice"; def: string; options: string[] }
  | { type: "text"; def: string; max: number; pattern: string }
);

const bool = (key: string, label: string, def = true): Field => ({ key, label, type: "bool", def });
const int = (key: string, label: string, def: number, min: number, max: number): Field =>
  ({ key, label, type: "int", def, min, max });

export const GROUPS: { title: string; fields: Field[] }[] = [
  {
    title: "Game mode and server",
    fields: [
      { key: "gamemode", label: "Game mode", type: "choice", def: "survival", options: ["survival", "creative", "adventure"] },
      bool("cheats", "Cheats: commands for listed players (creative only)", false),
      { key: "motd", label: "Server list message", type: "text", def: "", max: 59, pattern: "[A-Za-z0-9 .,!?_\\-]*" },
      int("max_players", "Max players", 20, 1, 50),
      int("view_distance", "View distance (chunks)", 10, 3, 16),
      int("simulation_distance", "Simulation distance (chunks)", 10, 3, 12),
      int("idle_kick", "Kick idle players after (minutes, 0 = never)", 0, 0, 120),
    ],
  },
  {
    title: "Backups",
    fields: [int("backup_hours", "Automatic backup every (hours, 0 = manual only)", 24, 0, 168)],
  },
  {
    title: "World generation",
    fields: [
      { key: "seed", label: "Seed (blank = random)", type: "text", def: "", max: 32, pattern: "[A-Za-z0-9 _\\-]*" },
      { key: "world_type", label: "World type", type: "choice", def: "normal", options: ["normal", "flat", "large_biomes", "amplified", "single_biome_surface"] },
      bool("structures", "Villages, temples and other structures"),
      bool("allow_entering_nether_using_portals", "Nether portals work"),
    ],
  },
  {
    title: "Players",
    fields: [
      bool("pvp", "PvP"),
      bool("keep_inventory", "Keep inventory on death", false),
      bool("immediate_respawn", "Respawn instantly", false),
      bool("natural_health_regeneration", "Health regenerates"),
      bool("fall_damage", "Fall damage"),
      bool("fire_damage", "Fire damage"),
      bool("drowning_damage", "Drowning damage"),
      bool("freeze_damage", "Freeze damage"),
      bool("ender_pearls_vanish_on_death", "Thrown ender pearls vanish on death"),
      bool("limited_crafting", "Only craft unlocked recipes", false),
      int("players_sleeping_percentage", "% of players needed to sleep", 100, 0, 100),
      int("respawn_radius", "Spawn spread (blocks)", 10, 0, 64),
    ],
  },
  {
    title: "Mobs",
    fields: [
      bool("spawn_mobs", "Mobs spawn naturally"),
      bool("spawn_monsters", "Monsters spawn"),
      bool("spawn_phantoms", "Phantoms"),
      bool("spawn_patrols", "Pillager patrols"),
      bool("spawn_wandering_traders", "Wandering traders"),
      bool("spawn_wardens", "Wardens"),
      bool("raids", "Raids"),
      bool("mob_griefing", "Mobs can damage blocks"),
      bool("forgive_dead_players", "Angry mobs forgive dead players"),
      bool("universal_anger", "Angry mobs attack everyone", false),
    ],
  },
  {
    title: "Environment and chat",
    fields: [
      bool("advance_time", "Day and night cycle"),
      bool("advance_weather", "Weather changes"),
      bool("tnt_explodes", "TNT explodes"),
      int("fire_spread_radius_around_player", "Fire spread distance (0 = off, -1 = everywhere)", 128, -1, 512),
      int("random_tick_speed", "Growth speed (random ticks, normal is 3)", 3, 0, 100),
      bool("show_death_messages", "Death messages"),
      bool("show_advancement_messages", "Advancement messages"),
      bool("locator_bar", "Player locator bar"),
      bool("reduced_debug_info", "Hide coordinates on F3", false),
    ],
  },
];

export const FIELDS = GROUPS.flatMap((g) => g.fields);
export const DEFAULTS: Settings = Object.fromEntries(FIELDS.map((f) => [f.key, f.def]));

export const PRESETS: { label: string; difficulty: string; hardcore: boolean; settings: Settings }[] = [
  { label: "Vanilla survival", difficulty: "normal", hardcore: false, settings: {} },
  { label: "Hardcore", difficulty: "hard", hardcore: true, settings: {} },
  {
    label: "Creative build",
    difficulty: "peaceful",
    hardcore: false,
    settings: { gamemode: "creative", cheats: true, world_type: "flat", structures: false, spawn_mobs: false,
      advance_time: false, advance_weather: false, tnt_explodes: false, pvp: false },
  },
  { label: "Chill", difficulty: "easy", hardcore: false, settings: { keep_inventory: true, pvp: false, players_sleeping_percentage: 1, mob_griefing: false } },
];
