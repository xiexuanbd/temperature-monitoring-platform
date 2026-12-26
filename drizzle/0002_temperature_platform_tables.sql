DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE floors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', example INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 502, network TEXT NOT NULL DEFAULT '4G', connection_mode TEXT NOT NULL DEFAULT 'direct', retry_count INTEGER NOT NULL DEFAULT 1, poll_interval_sec INTEGER NOT NULL DEFAULT 60, timeout_ms INTEGER NOT NULL DEFAULT 3000, enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'unconfigured', last_poll_at INTEGER, last_ok_at INTEGER, fail_count INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', example INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE devices (id INTEGER PRIMARY KEY AUTOINCREMENT, floor_id INTEGER NOT NULL, host_id INTEGER NOT NULL, name TEXT NOT NULL, slave_id INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', example INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE points (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, register_address INTEGER NOT NULL DEFAULT 0, byte_offset INTEGER NOT NULL DEFAULT 0, function_code INTEGER NOT NULL DEFAULT 3, byte_order TEXT NOT NULL DEFAULT 'AB', data_type TEXT NOT NULL DEFAULT 'int16', scale REAL NOT NULL DEFAULT 0.1, offset_value REAL NOT NULL DEFAULT 0, decimals INTEGER NOT NULL DEFAULT 1, alarm_low REAL, alarm_high REAL, hysteresis REAL NOT NULL DEFAULT 0.5, alarm_level TEXT NOT NULL DEFAULT 'general', warn_low REAL, warn_high REAL, severe_low REAL, severe_high REAL, valid_min REAL, valid_max REAL, confirm_count INTEGER NOT NULL DEFAULT 1, config_version INTEGER NOT NULL DEFAULT 1, last_quality TEXT NOT NULL DEFAULT 'none', breach_streak INTEGER NOT NULL DEFAULT 0, breach_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, example INTEGER NOT NULL DEFAULT 0, last_source TEXT NOT NULL DEFAULT '', last_value REAL, last_raw TEXT NOT NULL DEFAULT '', last_read_at INTEGER, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, point_id INTEGER NOT NULL, value REAL NOT NULL, raw_text TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, quality TEXT NOT NULL DEFAULT 'good', config_version INTEGER NOT NULL DEFAULT 1, recorded_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX readings_point_time ON readings (point_id, recorded_at);
--> statement-breakpoint
CREATE TABLE alarms (id INTEGER PRIMARY KEY AUTOINCREMENT, point_id INTEGER NOT NULL, direction TEXT NOT NULL, level TEXT NOT NULL, value REAL NOT NULL, threshold REAL NOT NULL, status TEXT NOT NULL DEFAULT 'active', triggered_at INTEGER NOT NULL, acked_at INTEGER, acked_by TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'real', recovered_at INTEGER);
--> statement-breakpoint
CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
