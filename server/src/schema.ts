import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

const ts = (name: string) => integer(name, { mode: "timestamp_ms" });

export const floors = sqliteTable("floors", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  sort: integer("sort").notNull().default(0),
  note: text("note").notNull().default(""),
  example: integer("example").notNull().default(0),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const hosts = sqliteTable("hosts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  ip: text("ip").notNull().default(""),
  port: integer("port").notNull().default(502),
  network: text("network").notNull().default("4G"),
  connectionMode: text("connection_mode", { enum: ["direct", "vpn", "longlink"] })
    .notNull()
    .default("direct"),
  retryCount: integer("retry_count").notNull().default(1),
  pollIntervalSec: integer("poll_interval_sec").notNull().default(60),
  timeoutMs: integer("timeout_ms").notNull().default(3000),
  enabled: integer("enabled").notNull().default(1),
  status: text("status", { enum: ["unknown", "online", "offline", "unconfigured"] })
    .notNull()
    .default("unconfigured"),
  lastPollAt: ts("last_poll_at"),
  lastOkAt: ts("last_ok_at"),
  failCount: integer("fail_count").notNull().default(0),
  lastError: text("last_error").notNull().default(""),
  note: text("note").notNull().default(""),
  example: integer("example").notNull().default(0),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const devices = sqliteTable("devices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  floorId: integer("floor_id").notNull(),
  hostId: integer("host_id").notNull(),
  name: text("name").notNull(),
  slaveId: integer("slave_id").notNull().default(1),
  note: text("note").notNull().default(""),
  example: integer("example").notNull().default(0),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const points = sqliteTable("points", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deviceId: integer("device_id").notNull(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["temperature", "humidity"] }).notNull(),
  registerAddress: integer("register_address").notNull().default(0),
  byteOffset: integer("byte_offset").notNull().default(0),
  functionCode: integer("function_code").notNull().default(3),
  byteOrder: text("byte_order").notNull().default("AB"),
  dataType: text("data_type", {
    enum: ["int16", "uint16", "int32", "uint32", "float32"],
  })
    .notNull()
    .default("int16"),
  scale: real("scale").notNull().default(0.1),
  offsetValue: real("offset_value").notNull().default(0),
  decimals: integer("decimals").notNull().default(1),
  alarmLow: real("alarm_low"),
  alarmHigh: real("alarm_high"),
  hysteresis: real("hysteresis").notNull().default(0.5),
  alarmLevel: text("alarm_level", { enum: ["warn", "general", "severe"] })
    .notNull()
    .default("general"),
  warnLow: real("warn_low"),
  warnHigh: real("warn_high"),
  severeLow: real("severe_low"),
  severeHigh: real("severe_high"),
  validMin: real("valid_min"),
  validMax: real("valid_max"),
  confirmCount: integer("confirm_count").notNull().default(1),
  configVersion: integer("config_version").notNull().default(1),
  lastQuality: text("last_quality", { enum: ["good", "bad", "none"] })
    .notNull()
    .default("none"),
  breachStreak: integer("breach_streak").notNull().default(0),
  breachKey: text("breach_key").notNull().default(""),
  recoverStreak: integer("recover_streak").notNull().default(0),
  enabled: integer("enabled").notNull().default(1),
  example: integer("example").notNull().default(0),
  lastSource: text("last_source").notNull().default(""),
  lastValue: real("last_value"),
  lastRaw: text("last_raw").notNull().default(""),
  lastReadAt: ts("last_read_at"),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const readings = sqliteTable("readings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pointId: integer("point_id").notNull(),
  value: real("value").notNull(),
  rawText: text("raw_text").notNull().default(""),
  source: text("source", { enum: ["poll", "ingest", "manual", "sim"] }).notNull(),
  quality: text("quality", { enum: ["good", "bad"] }).notNull().default("good"),
  configVersion: integer("config_version").notNull().default(1),
  recordedAt: ts("recorded_at").notNull().$defaultFn(() => new Date()),
});

export const alarms = sqliteTable("alarms", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  pointId: integer("point_id").notNull(),
  direction: text("direction", { enum: ["high", "low"] }).notNull(),
  level: text("level", { enum: ["warn", "general", "severe"] }).notNull(),
  value: real("value").notNull(),
  threshold: real("threshold").notNull(),
  status: text("status", { enum: ["active", "acked", "recovered"] })
    .notNull()
    .default("active"),
  triggeredAt: ts("triggered_at").notNull().$defaultFn(() => new Date()),
  ackedAt: ts("acked_at"),
  ackedBy: text("acked_by").notNull().default(""),
  source: text("source").notNull().default("real"),
  peakValue: real("peak_value"),
  recoveredAt: ts("recovered_at"),
});

export const logs = sqliteTable("logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  category: text("category", { enum: ["run", "alarm", "op"] }).notNull(),
  level: text("level", { enum: ["info", "warn", "error"] }).notNull().default("info"),
  message: text("message").notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  role: text("role", { enum: ["admin", "operator", "readonly"] }).notNull(),
  museId: text("muse_id").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: ts("created_at").notNull().$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
