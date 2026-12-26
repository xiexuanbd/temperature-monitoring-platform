import {
  defineAction,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

type Db = ReturnType<Ctx["db"]>;
type Point = typeof schema.points.$inferSelect;
type Host = typeof schema.hosts.$inferSelect;

const LEVEL_LABEL: Record<string, string> = {
  warn: "预警",
  general: "一般",
  severe: "严重",
};
const KIND_LABEL: Record<string, string> = {
  temperature: "温度",
  humidity: "湿度",
};
const UNIT: Record<string, string> = { temperature: "℃", humidity: "%RH" };

async function log(
  db: Db,
  category: "run" | "alarm" | "op",
  message: string,
  detail = "",
  level: "info" | "warn" | "error" = "info",
) {
  await db.insert(schema.logs).values({ category, level, message, detail });
}

async function currentUser(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  let users = await db.select().from(schema.users).orderBy(asc(schema.users.id));
  if (users.length === 0) {
    await db.insert(schema.users).values({ name: "管理员", role: "admin" });
    users = await db.select().from(schema.users).orderBy(asc(schema.users.id));
  }
  const [setting] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "current_user_id"));
  const found = users.find((u) => String(u.id) === setting?.value);
  return { users, current: found ?? users[0]! };
}

const ROLE_RANK = { readonly: 0, operator: 1, admin: 2 } as const;
type Role = keyof typeof ROLE_RANK;

// 权限绑定真实 viewer 身份，不信任客户端自选身份：
// - 定时任务/代理（delegate）按系统身份执行轮询与写入；
// - 空间所有者可用界面切换身份演示各角色权限（只能收紧自己）；
// - 协作者按 museId 映射到用户表角色，未映射者只读。
async function authIdentity(ctx: Ctx): Promise<{ name: string; role: Role; isOwner: boolean }> {
  const viewer = ctx.viewer;
  const delegate = viewer && "delegate" in viewer ? viewer.delegate : undefined;
  if (delegate === "schedule" || delegate === "agent") {
    return { name: delegate === "schedule" ? "定时轮询" : "Muse代理", role: "admin", isOwner: false };
  }
  if (viewer?.isOwner) {
    const { current } = await currentUser(ctx);
    return { name: current.name, role: current.enabled ? current.role : "readonly", isOwner: true };
  }
  if (viewer?.source === "peer") {
    const db = ctx.db<typeof schema>();
    const users = await db.select().from(schema.users);
    const mapped = users.find((u) => u.museId && u.museId === viewer.museId);
    if (mapped) {
      return { name: mapped.name, role: mapped.enabled ? mapped.role : "readonly", isOwner: false };
    }
    return { name: viewer.name ?? "访客", role: "readonly", isOwner: false };
  }
  return { name: "访客", role: "readonly", isOwner: false };
}

async function requireRole(ctx: Ctx, min: Role) {
  const identity = await authIdentity(ctx);
  if (ROLE_RANK[identity.role] < ROLE_RANK[min]) {
    throw new Error(
      `当前身份「${identity.name}」权限不足（需要${min === "admin" ? "管理员" : "操作员及以上"}）`,
    );
  }
  return identity;
}

function diffText(before: Record<string, unknown>, after: Record<string, unknown>) {
  const parts: string[] = [];
  for (const k of Object.keys(after)) {
    const a = before[k];
    const b = after[k];
    if (String(a ?? "") !== String(b ?? "")) parts.push(`${k}: ${a ?? "空"} → ${b ?? "空"}`);
  }
  return parts.join("；");
}

// ---------- Modbus 寄存器解析 ----------
export function registerCount(dataType: string) {
  return dataType.endsWith("32") ? 2 : 1;
}

export function parseRegisters(
  registers: number[],
  cfg: {
    dataType: string;
    byteOrder: string;
    scale: number;
    offsetValue: number;
    decimals: number;
    byteOffset?: number;
  },
): { raw: number; value: number; bytesHex: string } | null {
  const need = registerCount(cfg.dataType);
  const byteOffset = cfg.byteOffset ?? 0;
  const allBytes: number[] = [];
  for (const reg of registers) {
    const r = reg & 0xffff;
    allBytes.push((r >> 8) & 0xff, r & 0xff);
  }
  const src = allBytes.slice(byteOffset, byteOffset + need * 2);
  if (src.length < need * 2) return null;
  const order = cfg.byteOrder.toUpperCase();
  if (order.length !== src.length) return null;
  const bytes = [...order].map((ch) => src[ch.charCodeAt(0) - 65]);
  if (bytes.some((b) => b === undefined)) return null;
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  bytes.forEach((b, i) => view.setUint8(i, b!));
  let raw: number;
  switch (cfg.dataType) {
    case "int16":
      raw = view.getInt16(0, false);
      break;
    case "uint16":
      raw = view.getUint16(0, false);
      break;
    case "int32":
      raw = view.getInt32(0, false);
      break;
    case "uint32":
      raw = view.getUint32(0, false);
      break;
    case "float32":
      raw = view.getFloat32(0, false);
      break;
    default:
      return null;
  }
  const factor = 10 ** cfg.decimals;
  const value = Math.round((raw * cfg.scale + cfg.offsetValue) * factor) / factor;
  const bytesHex = bytes
    .map((b) => b!.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");
  return { raw, value, bytesHex };
}

// ---------- 读数入库 + 报警判定 ----------
const LEVEL_RANK: Record<string, number> = { warn: 1, general: 2, severe: 3 };

function levelForValue(point: Point, value: number): { direction: "high" | "low"; level: string; threshold: number } | null {
  // 分级阈值：预警 warn / 一般 alarmLow-High / 严重 severe；未配置的级别跳过。
  // 若只配置了一般阈值，则以测点的 alarmLevel 作为该级等级（兼容简单配置）。
  const highs: [string, number | null][] = [
    ["severe", point.severeHigh],
    [point.warnHigh === null && point.severeHigh === null ? point.alarmLevel : "general", point.alarmHigh],
    ["warn", point.warnHigh],
  ];
  for (const [level, th] of highs) {
    if (th !== null && value > th) return { direction: "high", level, threshold: th };
  }
  const lows: [string, number | null][] = [
    ["severe", point.severeLow],
    [point.warnLow === null && point.severeLow === null ? point.alarmLevel : "general", point.alarmLow],
    ["warn", point.warnLow],
  ];
  for (const [level, th] of lows) {
    if (th !== null && value < th) return { direction: "low", level, threshold: th };
  }
  return null;
}

async function storeReading(
  db: Db,
  point: Point,
  value: number,
  rawText: string,
  source: "poll" | "ingest" | "manual" | "sim",
  rawRegisters?: number[],
) {
  const now = new Date();
  const unit = UNIT[point.kind];
  const label = `${point.name}（${KIND_LABEL[point.kind]}）`;
  // 数据质量：0xFFFF 全FF、NaN、超合理量程 → 异常，不作正常值、不触发超限报警
  const allFF = rawRegisters !== undefined && rawRegisters.length > 0 &&
    rawRegisters.every((r) => (r & 0xffff) === 0xffff);
  const validMin = point.validMin ?? (point.kind === "temperature" ? -40 : 0);
  const validMax = point.validMax ?? (point.kind === "temperature" ? 85 : 100);
  const outOfRange = value < validMin || value > validMax;
  const bad = allFF || !Number.isFinite(value) || outOfRange;
  await db.insert(schema.readings).values({
    pointId: point.id,
    value: Number.isFinite(value) ? value : 0,
    rawText,
    source,
    quality: bad ? "bad" : "good",
    configVersion: point.configVersion,
    recordedAt: now,
  });
  if (bad) {
    await db.update(schema.points)
      .set({ lastQuality: "bad", lastRaw: rawText, lastReadAt: now, lastSource: source })
      .where(eq(schema.points.id, point.id));
    await log(db, "run",
      `数据异常：${label} 原始 ${rawText} 解析 ${value}${unit}（${allFF ? "寄存器全0xFFFF" : outOfRange ? "超出合理量程" : "非数值"}），已标记异常，不触发超限报警`,
      "", "warn");
    return "bad" as const;
  }
  await db.update(schema.points)
    .set({ lastValue: value, lastRaw: rawText, lastReadAt: now, lastQuality: "good", lastSource: source })
    .where(eq(schema.points.id, point.id));

  const open = await db.select().from(schema.alarms)
    .where(and(eq(schema.alarms.pointId, point.id), ne(schema.alarms.status, "recovered")));
  const hit = levelForValue(point, value);

  if (!hit) {
    // 恢复判定：回到阈值 ∓ 回差以内且连续 3 次才恢复，防抖
    const recoverStreak = point.recoverStreak + 1;
    await db.update(schema.points)
      .set({ recoverStreak, breachStreak: 0, breachKey: "" })
      .where(eq(schema.points.id, point.id));
    for (const a of open) {
      const recovered = recoverStreak >= 3 && (a.direction === "high"
        ? value <= a.threshold - point.hysteresis
        : value >= a.threshold + point.hysteresis);
      if (recovered) {
        await db.update(schema.alarms)
          .set({ status: "recovered", recoveredAt: now, value })
          .where(eq(schema.alarms.id, a.id));
        await log(db, "alarm",
          `报警恢复：${label} 回到 ${value}${unit}（${LEVEL_LABEL[a.level]}阈值 ${a.threshold}${unit}，回差 ${point.hysteresis}）`);
      }
    }
    return "good" as const;
  }

  // 连续次数防抖：同一方向+等级连续达到 confirmCount 次才触发/升级
  const key = `${hit.direction}-${hit.level}`;
  const streak = point.breachKey === key ? point.breachStreak + 1 : 1;
  await db.update(schema.points)
    .set({ breachStreak: streak, breachKey: key, recoverStreak: 0 })
    .where(eq(schema.points.id, point.id));
  const existing = open.find((a) => a.direction === hit.direction);
  const isUpgrade = existing !== undefined &&
    (LEVEL_RANK[hit.level] ?? 0) > (LEVEL_RANK[existing.level] ?? 0);
  const needConfirm = hit.level === "severe" ? 1 : Math.max(1, point.confirmCount);
  if ((!existing || isUpgrade) && streak < needConfirm) {
    return "good" as const; // 未达到连续确认次数，先不报警
  }
  if (!existing) {
    await db.insert(schema.alarms).values({
      pointId: point.id, direction: hit.direction, level: hit.level as Point["alarmLevel"],
      value, peakValue: value, threshold: hit.threshold, status: "active", triggeredAt: now,
      source: source === "sim" ? "sim" : "real",
    });
    await log(db, "alarm",
      `${source === "sim" ? "[模拟] " : ""}${LEVEL_LABEL[hit.level]}报警：${label} ${value}${unit} ${hit.direction === "high" ? "高于" : "低于"}${LEVEL_LABEL[hit.level]}阈值 ${hit.threshold}${unit}`,
      "", hit.level === "severe" ? "error" : "warn");
  } else if (isUpgrade) {
    await db.update(schema.alarms)
      .set({ level: hit.level as Point["alarmLevel"], value,
        peakValue: hit.direction === "high"
          ? Math.max(existing.peakValue ?? value, value)
          : Math.min(existing.peakValue ?? value, value),
        threshold: hit.threshold,
        status: "active", ackedAt: null, ackedBy: "" })
      .where(eq(schema.alarms.id, existing.id));
    await log(db, "alarm",
      `报警升级为${LEVEL_LABEL[hit.level]}：${label} ${value}${unit}（阈值 ${hit.threshold}${unit}）`,
      "", hit.level === "severe" ? "error" : "warn");
  } else {
    // 同一次超限只保留一条事件，更新当前值；等级回落时同步降级
    await db.update(schema.alarms)
      .set({ value, level: hit.level as Point["alarmLevel"], threshold: hit.threshold,
        peakValue: hit.direction === "high"
          ? Math.max(existing.peakValue ?? value, value)
          : Math.min(existing.peakValue ?? value, value) })
      .where(eq(schema.alarms.id, existing.id));
  }
  return "good" as const;
}

async function pointsOfHost(db: Db, hostId: number) {
  const devices = await db
    .select()
    .from(schema.devices)
    .where(eq(schema.devices.hostId, hostId));
  if (devices.length === 0) return { devices, points: [] as Point[] };
  const points = await db
    .select()
    .from(schema.points)
    .where(
      inArray(
        schema.points.deviceId,
        devices.map((d) => d.id),
      ),
    );
  return { devices, points };
}

async function ingestRegistersCore(
  db: Db,
  hostId: number,
  startAddress: number,
  registers: number[],
  slaveId: number | null,
  source: "poll" | "ingest" | "sim",
) {
  const { devices, points } = await pointsOfHost(db, hostId);
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const results: { pointId: number; name: string; value: number }[] = [];
  const rejected: { pointId: number; name: string; reason: string }[] = [];
  for (const point of points) {
    if (!point.enabled) continue;
    const device = deviceById.get(point.deviceId);
    if (slaveId !== null && device && device.slaveId !== slaveId) continue;
    const offset = point.registerAddress - startAddress;
    const need = registerCount(point.dataType);
    const extraRegs = Math.ceil((point.byteOffset + need * 2) / 2);
    if (offset < 0 || offset + extraRegs > registers.length) continue;
    const slice = registers.slice(offset, offset + extraRegs);
    const parsed = parseRegisters(slice, point);
    if (!parsed) continue;
    const rawText = slice
      .map((r) => "0x" + (r & 0xffff).toString(16).padStart(4, "0").toUpperCase())
      .join(" ");
    const quality = await storeReading(db, point, parsed.value, rawText, source, slice.slice(0, need));
    if (quality === "bad") {
      rejected.push({ pointId: point.id, name: point.name,
        reason: `原始 ${rawText} 为异常值（0xFFFF/超量程/非数值），已标记数据异常，未更新正常读数` });
    } else {
      results.push({ pointId: point.id, name: point.name, value: parsed.value });
    }
  }
  return { updated: results, rejected };
}

async function readRegistersWithRetry(
  ctx: Ctx, host: Host, slaveId: number, fc: number,
  address: number, quantity: number,
): Promise<{ ok: boolean; registers: number[]; error: string }> {
  let lastError = "";
  for (let attempt = 0; attempt <= Math.min(host.retryCount, 3); attempt++) {
    try {
      const res = await ctx.executePrivileged(privileged.modbusRead, {
        ip: host.ip.trim(), port: host.port, unitId: slaveId,
        functionCode: fc, address, quantity, timeoutMs: host.timeoutMs,
      });
      if (res.ok) return { ok: true, registers: res.registers, error: "" };
      lastError = res.error;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, registers: [], error: lastError };
}

async function pollHostCore(ctx: Ctx, host: Host) {
  const db = ctx.db<typeof schema>();
  const startedAt = Date.now();
  const now = new Date();
  if (host.connectionMode === "longlink") {
    return {
      ok: false, updated: 0,
      message: `主机「${host.name}」为长连接接入方式：需主机主动与云端建连后由云端下发读取请求，该通道待主机协议确认后启用，当前未假装已连接`,
    };
  }
  if (!host.ip.trim()) {
    return { ok: false, message: `主机「${host.name}」未配置 IP/域名，无法轮询`, updated: 0 };
  }
  const { devices, points } = await pointsOfHost(db, host.id);
  const enabled = points.filter((p) => p.enabled);
  if (enabled.length === 0) {
    return { ok: false, message: `主机「${host.name}」下没有启用的测点`, updated: 0 };
  }
  // 按 从站+功能码 分组，连续寄存器合并批量读取；单主机串行
  const groups = new Map<string, { slaveId: number; fc: number; pts: Point[] }>();
  for (const p of enabled) {
    const device = devices.find((d) => d.id === p.deviceId);
    const slaveId = device?.slaveId ?? 1;
    const key = `${slaveId}-${p.functionCode}`;
    const g = groups.get(key) ?? { slaveId, fc: p.functionCode, pts: [] };
    g.pts.push(p);
    groups.set(key, g);
  }
  let updated = 0;
  const errors: string[] = [];
  // 分段降级：整段读取失败时二分拆段重试，尽量保住部分测点
  const readSegment = async (
    slaveId: number, fc: number, start: number, quantity: number, depth: number,
  ): Promise<void> => {
    const res = await readRegistersWithRetry(ctx, host, slaveId, fc, start, quantity);
    if (res.ok) {
      const got = await ingestRegistersCore(db, host.id, start, res.registers, slaveId, "poll");
      updated += got.updated.length;
      return;
    }
    if (quantity > 2 && depth < 3) {
      const half = Math.floor(quantity / 2);
      await readSegment(slaveId, fc, start, half, depth + 1);
      await readSegment(slaveId, fc, start + half, quantity - half, depth + 1);
      return;
    }
    errors.push(`从站${slaveId} FC${fc} @${start}×${quantity}: ${res.error}`);
  };
  for (const g of groups.values()) {
    const start = Math.min(...g.pts.map((p) => p.registerAddress));
    const end = Math.max(
      ...g.pts.map((p) => p.registerAddress +
        Math.ceil((p.byteOffset + registerCount(p.dataType) * 2) / 2)),
    );
    await readSegment(g.slaveId, g.fc, start, Math.min(end - start, 125), 0);
  }
  const ok = updated > 0;
  await db.update(schema.hosts)
    .set({
      lastPollAt: now,
      lastOkAt: ok ? now : host.lastOkAt,
      status: ok ? "online" : "offline",
      failCount: ok ? 0 : host.failCount + 1,
      lastError: errors.join("；"),
    })
    .where(eq(schema.hosts.id, host.id));
  await log(db, "run",
    ok
      ? `轮询${errors.length ? "部分成功" : "成功"}：主机「${host.name}」更新 ${updated} 个测点，耗时 ${Date.now() - startedAt}ms${errors.length ? "；失败段：" + errors.join("；") : ""}`
      : `轮询失败：主机「${host.name}」${errors.join("；") || "无测点更新"}（耗时 ${Date.now() - startedAt}ms，连续失败 ${host.failCount + 1} 次${host.failCount + 1 >= 5 ? "，已熔断降频" : ""}）`,
    "", ok ? "info" : "error");
  return {
    ok,
    message: ok
      ? `轮询完成，更新 ${updated} 个测点${errors.length ? "（部分段失败，见运行日志）" : ""}`
      : `轮询失败：${errors.join("；") || "无测点更新"}`,
    updated,
  };
}


// ---------- 模拟模式（明确标注，不冒充真实采集） ----------
function encodeRegisters(point: Point, value: number): number[] {
  const rawFloat = (value - point.offsetValue) / (point.scale || 1);
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  const need = registerCount(point.dataType);
  const bytes: number[] = [];
  if (point.dataType === "float32") {
    view.setFloat32(0, rawFloat, false);
    for (let i = 0; i < 4; i++) bytes.push(view.getUint8(i));
  } else if (need === 1) {
    view.setUint16(0, Math.round(rawFloat) & 0xffff, false);
    bytes.push(view.getUint8(0), view.getUint8(1));
  } else {
    view.setUint32(0, Math.round(rawFloat) >>> 0, false);
    for (let i = 0; i < 4; i++) bytes.push(view.getUint8(i));
  }
  const src = new Array<number>(bytes.length).fill(0);
  [...point.byteOrder.toUpperCase()].forEach((ch, i) => {
    src[ch.charCodeAt(0) - 65] = bytes[i]!;
  });
  const regs: number[] = [];
  for (let i = 0; i < src.length; i += 2) regs.push(((src[i]! << 8) | src[i + 1]!) & 0xffff);
  return regs;
}

async function simTickCore(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const [offlineSetting] = await db.select().from(schema.settings)
    .where(eq(schema.settings.key, "sim_offline"));
  const hosts = await db.select().from(schema.hosts);
  const now = new Date();
  const [scenarioSetting] = await db.select().from(schema.settings)
    .where(eq(schema.settings.key, "sim_scenario"));
  if (offlineSetting?.value === "1" || scenarioSetting?.value === "offline") {
    for (const h of hosts.filter((x) => x.example)) {
      await db.update(schema.hosts)
        .set({ status: "offline", lastPollAt: now, failCount: h.failCount + 1,
          lastError: "[模拟] 主机离线演示" })
        .where(eq(schema.hosts.id, h.id));
    }
    await log(db, "run", "[模拟] 示例主机离线演示：本轮无数据，页面显示数据过期", "", "warn");
    return { updated: 0, message: "模拟离线中：示例主机无数据上报" };
  }
  const points = await db.select().from(schema.points).orderBy(asc(schema.points.id));
  const simSettings = await db.select().from(schema.settings);
  const simMap = new Map(simSettings.map((r) => [r.key, r.value]));
  const scenario = simMap.get("sim_scenario") ?? "mixed";
  const speed = Number(simMap.get("sim_speed") ?? 1) || 1;
  // 模拟时钟：每轮按倍速推进（基准每轮20秒），场景事件用正弦包络爬升回落
  const clockMs = Number(simMap.get("sim_clock_ms") ?? Date.now()) + 20000 * speed;
  await setSetting(db, "sim_clock_ms", String(clockMs));
  const t = clockMs / 1000;
  let updated = 0;
  for (const [idx, point] of points.entries()) {
    if (!point.enabled) continue;
    const phase = idx * 1.7;
    const wave = Math.sin((t / 480) * Math.PI * 2 + phase);
    const jitter = Math.sin(t / 37 + idx * 3.1) * 0.3;
    const envelope = Math.max(0, Math.sin((t / 600) * Math.PI * 2 + phase)) ** 2;
    let value = point.kind === "temperature"
      ? 24.5 + 2.5 * wave + jitter
      : 52 + 10 * Math.sin((t / 480) * Math.PI * 2 + phase + 1) + jitter * 4;
    if (scenario === "mixed" || scenario === "overtemp") {
      if (point.kind === "temperature") value += 7 * envelope;
    }
    if (scenario === "mixed" || scenario === "humidity") {
      if (point.kind === "humidity") value += 26 * envelope;
    }
    value = Math.round(value * 10) / 10;
    // 反算原始寄存器，再走完整解析链路（字节序/倍率/偏移/报警判定）
    const regs = encodeRegisters(point, value);
    const parsed = parseRegisters(regs, point);
    if (!parsed) continue;
    const rawText = regs.map((r) => "0x" + r.toString(16).padStart(4, "0").toUpperCase()).join(" ");
    await storeReading(db, point, parsed.value, rawText, "sim", regs);
    updated++;
  }
  for (const h of hosts.filter((x) => x.example)) {
    await db.update(schema.hosts)
      .set({ status: "online", lastPollAt: now, lastOkAt: now, failCount: 0, lastError: "" })
      .where(eq(schema.hosts.id, h.id));
  }
  await log(db, "run", `[模拟] 模拟轮询完成，生成 ${updated} 个测点读数（模拟数据，非真实采集）`);
  return { updated, message: `模拟轮询完成，更新 ${updated} 个测点（模拟数据）` };
}

async function setSetting(db: Db, key: string, value: string) {
  await db.insert(schema.settings).values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

// ---------- 响应形状 ----------
const floorOut = z.object({
  id: z.number(), name: z.string(), sort: z.number(), note: z.string(), example: z.boolean(),
});
const hostOut = z.object({
  id: z.number(), name: z.string(), ip: z.string(), port: z.number(),
  network: z.string(), connectionMode: z.string(), retryCount: z.number(), pollIntervalSec: z.number(), timeoutMs: z.number(),
  enabled: z.boolean(), status: z.string(),
  lastPollAt: z.number().nullable(), lastOkAt: z.number().nullable(),
  failCount: z.number(), lastError: z.string(), note: z.string(), example: z.boolean(),
});
const deviceOut = z.object({
  id: z.number(), floorId: z.number(), hostId: z.number(), name: z.string(),
  slaveId: z.number(), note: z.string(), example: z.boolean(),
});
const pointOut = z.object({
  id: z.number(), deviceId: z.number(), floorId: z.number(), hostId: z.number(),
  floorName: z.string(), deviceName: z.string(), hostName: z.string(),
  name: z.string(), kind: z.string(), registerAddress: z.number(), byteOffset: z.number(),
  registerCount: z.number(), functionCode: z.number(), byteOrder: z.string(),
  dataType: z.string(), scale: z.number(), offsetValue: z.number(),
  decimals: z.number(), alarmLow: z.number().nullable(),
  alarmHigh: z.number().nullable(), hysteresis: z.number(),
  alarmLevel: z.string(), warnLow: z.number().nullable(), warnHigh: z.number().nullable(),
  severeLow: z.number().nullable(), severeHigh: z.number().nullable(),
  validMin: z.number().nullable(), validMax: z.number().nullable(),
  confirmCount: z.number(), configVersion: z.number(), lastQuality: z.string(),
  enabled: z.boolean(),
  lastValue: z.number().nullable(), lastRaw: z.string(), lastSource: z.string(), example: z.boolean(),
  lastReadAt: z.number().nullable(),
});
const alarmOut = z.object({
  id: z.number(), pointId: z.number(), pointName: z.string(),
  floorName: z.string(), kind: z.string(), direction: z.string(),
  level: z.string(), value: z.number(), threshold: z.number(),
  status: z.string(), triggeredAt: z.number(),
  ackedAt: z.number().nullable(), ackedBy: z.string(),
  peakValue: z.number().nullable(), source: z.string(),
  recoveredAt: z.number().nullable(),
});
const okOut = z.object({ ok: z.boolean(), message: z.string() });

async function alarmRows(db: Db, rows: (typeof schema.alarms.$inferSelect)[]) {
  const points = await db.select().from(schema.points);
  const devices = await db.select().from(schema.devices);
  const floors = await db.select().from(schema.floors);
  return rows.map((a) => {
    const p = points.find((x) => x.id === a.pointId);
    const d = devices.find((x) => x.id === p?.deviceId);
    const f = floors.find((x) => x.id === d?.floorId);
    return {
      id: a.id, pointId: a.pointId, pointName: p?.name ?? `测点#${a.pointId}`,
      floorName: f?.name ?? "", kind: p?.kind ?? "temperature",
      direction: a.direction, level: a.level, value: a.value,
      threshold: a.threshold, status: a.status,
      triggeredAt: a.triggeredAt.getTime(),
      ackedAt: a.ackedAt?.getTime() ?? null, ackedBy: a.ackedBy,
      peakValue: a.peakValue, source: a.source,
      recoveredAt: a.recoveredAt?.getTime() ?? null,
    };
  });
}

export const Actions = {
  getState: defineAction({
    description: "查询平台全部状态：楼层、主机、设备、测点及最新读数、未恢复报警、用户与设置。",
    request: z.object({}),
    response: z.object({
      floors: z.array(floorOut),
      hosts: z.array(hostOut),
      devices: z.array(deviceOut),
      points: z.array(pointOut),
      activeAlarms: z.array(alarmOut),
      users: z.array(z.object({
        id: z.number(), name: z.string(), role: z.string(), enabled: z.boolean(),
        museId: z.string(),
      })),
      currentUserId: z.number(),
      currentName: z.string(),
      currentRole: z.string(),
      isOwner: z.boolean(),
      staleMinutes: z.number(),
      simMode: z.boolean(),
      simOffline: z.boolean(),
      simScenario: z.string(),
      simSpeed: z.number(),
      serverNow: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const { users, current } = await currentUser(ctx);
      const identity = await authIdentity(ctx);
      const floors = await db.select().from(schema.floors)
        .orderBy(asc(schema.floors.sort), asc(schema.floors.id));
      const hosts = await db.select().from(schema.hosts).orderBy(asc(schema.hosts.id));
      const devices = await db.select().from(schema.devices).orderBy(asc(schema.devices.id));
      const points = await db.select().from(schema.points).orderBy(asc(schema.points.id));
      const alarms = await db.select().from(schema.alarms)
        .where(ne(schema.alarms.status, "recovered"))
        .orderBy(desc(schema.alarms.triggeredAt));
      const settingRows = await db.select().from(schema.settings);
      const settingMap = new Map(settingRows.map((r) => [r.key, r.value]));
      const stale = { value: settingMap.get("stale_minutes") };
      return {
        floors: floors.map((f) => ({ id: f.id, name: f.name, sort: f.sort, note: f.note, example: !!f.example })),
        hosts: hosts.map((h) => ({
          id: h.id, name: h.name, ip: h.ip, port: h.port, network: h.network,
          connectionMode: h.connectionMode, retryCount: h.retryCount,
          pollIntervalSec: h.pollIntervalSec, timeoutMs: h.timeoutMs,
          enabled: !!h.enabled,
          status: !h.ip.trim() && h.connectionMode !== "longlink"
            ? "unconfigured"
            : h.lastOkAt && Date.now() - h.lastOkAt.getTime() > h.pollIntervalSec * 3000
              ? "offline"
              : h.status,
          lastPollAt: h.lastPollAt?.getTime() ?? null,
          lastOkAt: h.lastOkAt?.getTime() ?? null,
          failCount: h.failCount, lastError: h.lastError, note: h.note, example: !!h.example,
        })),
        devices: devices.map((d) => ({
          id: d.id, floorId: d.floorId, hostId: d.hostId, name: d.name,
          slaveId: d.slaveId, note: d.note, example: !!d.example,
        })),
        points: points.map((p) => {
          const d = devices.find((x) => x.id === p.deviceId);
          const f = floors.find((x) => x.id === d?.floorId);
          const h = hosts.find((x) => x.id === d?.hostId);
          return {
            id: p.id, deviceId: p.deviceId, floorId: d?.floorId ?? 0,
            hostId: d?.hostId ?? 0, floorName: f?.name ?? "",
            deviceName: d?.name ?? "", hostName: h?.name ?? "",
            name: p.name, kind: p.kind, registerAddress: p.registerAddress, byteOffset: p.byteOffset,
            registerCount: registerCount(p.dataType),
            functionCode: p.functionCode, byteOrder: p.byteOrder,
            dataType: p.dataType, scale: p.scale, offsetValue: p.offsetValue,
            decimals: p.decimals, alarmLow: p.alarmLow, alarmHigh: p.alarmHigh,
            hysteresis: p.hysteresis, alarmLevel: p.alarmLevel,
            warnLow: p.warnLow, warnHigh: p.warnHigh,
            severeLow: p.severeLow, severeHigh: p.severeHigh,
            validMin: p.validMin, validMax: p.validMax,
            confirmCount: p.confirmCount, configVersion: p.configVersion,
            lastQuality: p.lastQuality,
            enabled: !!p.enabled, lastValue: p.lastValue, lastRaw: p.lastRaw,
            lastSource: p.lastSource, example: !!p.example,
            lastReadAt: p.lastReadAt?.getTime() ?? null,
          };
        }),
        activeAlarms: await alarmRows(db, alarms),
        users: users.map((u) => ({
          id: u.id, name: u.name, role: u.role, enabled: !!u.enabled, museId: u.museId,
        })),
        currentUserId: current.id,
        currentName: identity.name,
        currentRole: identity.role,
        isOwner: identity.isOwner,
        staleMinutes: Number(stale.value ?? 5) || 5,
        simMode: settingMap.get("sim_mode") === "1",
        simOffline: settingMap.get("sim_offline") === "1",
        simScenario: settingMap.get("sim_scenario") ?? "mixed",
        simSpeed: Number(settingMap.get("sim_speed") ?? 1) || 1,
        serverNow: Date.now(),
      };
    },
  }),

  saveFloor: defineAction({
    description: "新建或修改楼层（楼层可自由增删设置）。",
    request: z.object({
      id: z.number().optional(),
      name: z.string().trim().min(1, "楼层名称不能为空").max(50),
      sort: z.number().int().default(0),
      note: z.string().max(200).default(""),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      if (args.id) {
        const [before] = await db.select().from(schema.floors)
          .where(eq(schema.floors.id, args.id));
        if (!before) throw new Error("楼层不存在");
        await db.update(schema.floors)
          .set({ name: args.name, sort: args.sort, note: args.note })
          .where(eq(schema.floors.id, args.id));
        await log(db, "op", `${user.name} 修改楼层「${before.name}」`,
          diffText({ 名称: before.name, 排序: before.sort, 备注: before.note },
            { 名称: args.name, 排序: args.sort, 备注: args.note }));
      } else {
        await db.insert(schema.floors)
          .values({ name: args.name, sort: args.sort, note: args.note });
        await log(db, "op", `${user.name} 新建楼层「${args.name}」`);
      }
      ctx.invalidateQueries();
      return { ok: true, message: "楼层已保存" };
    },
  }),

  deleteFloor: defineAction({
    description: "删除楼层（其下有设备时拒绝，需先处理设备）。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const devs = await db.select().from(schema.devices)
        .where(eq(schema.devices.floorId, args.id));
      if (devs.length > 0) throw new Error(`该楼层下还有 ${devs.length} 台设备，请先删除或迁移设备`);
      const [before] = await db.select().from(schema.floors)
        .where(eq(schema.floors.id, args.id));
      await db.delete(schema.floors).where(eq(schema.floors.id, args.id));
      await log(db, "op", `${user.name} 删除楼层「${before?.name ?? args.id}」`);
      ctx.invalidateQueries();
      return { ok: true, message: "楼层已删除" };
    },
  }),

  saveHost: defineAction({
    description: "新建或修改主机（4G 联网、Modbus TCP 地址/端口、轮询周期、超时）。",
    request: z.object({
      id: z.number().optional(),
      name: z.string().trim().min(1, "主机名称不能为空").max(50),
      ip: z.string().trim().max(100).default(""),
      port: z.number().int().min(1).max(65535).default(502),
      network: z.string().max(20).default("4G"),
      connectionMode: z.enum(["direct", "vpn", "longlink"]).default("direct"),
      retryCount: z.number().int().min(0).max(3).default(1),
      pollIntervalSec: z.number().int().min(10).max(86400).default(60),
      timeoutMs: z.number().int().min(200).max(30000).default(3000),
      enabled: z.boolean().default(true),
      note: z.string().max(200).default(""),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const values = {
        name: args.name, ip: args.ip, port: args.port, network: args.network,
        connectionMode: args.connectionMode, retryCount: args.retryCount,
        pollIntervalSec: args.pollIntervalSec, timeoutMs: args.timeoutMs,
        enabled: args.enabled ? 1 : 0, note: args.note,
      };
      if (args.id) {
        const [before] = await db.select().from(schema.hosts)
          .where(eq(schema.hosts.id, args.id));
        if (!before) throw new Error("主机不存在");
        await db.update(schema.hosts).set(values).where(eq(schema.hosts.id, args.id));
        await log(db, "op", `${user.name} 修改主机「${before.name}」`,
          diffText(
            { 名称: before.name, 地址: before.ip, 端口: before.port, 联网: before.network, 轮询秒: before.pollIntervalSec, 超时ms: before.timeoutMs, 启用: before.enabled },
            { 名称: args.name, 地址: args.ip, 端口: args.port, 联网: args.network, 轮询秒: args.pollIntervalSec, 超时ms: args.timeoutMs, 启用: values.enabled },
          ));
      } else {
        await db.insert(schema.hosts).values(values);
        await log(db, "op", `${user.name} 新建主机「${args.name}」`,
          args.ip ? `${args.ip}:${args.port}` : "未配置地址");
      }
      ctx.invalidateQueries();
      return { ok: true, message: "主机已保存" };
    },
  }),

  deleteHost: defineAction({
    description: "删除主机（其下有设备时拒绝）。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const devs = await db.select().from(schema.devices)
        .where(eq(schema.devices.hostId, args.id));
      if (devs.length > 0) throw new Error(`该主机下还有 ${devs.length} 台设备，请先处理`);
      const [before] = await db.select().from(schema.hosts)
        .where(eq(schema.hosts.id, args.id));
      await db.delete(schema.hosts).where(eq(schema.hosts.id, args.id));
      await log(db, "op", `${user.name} 删除主机「${before?.name ?? args.id}」`);
      ctx.invalidateQueries();
      return { ok: true, message: "主机已删除" };
    },
  }),

  saveDevice: defineAction({
    description: "新建或修改设备（所属楼层、所属主机、Modbus 从站地址）。",
    request: z.object({
      id: z.number().optional(),
      floorId: z.number(),
      hostId: z.number(),
      name: z.string().trim().min(1, "设备名称不能为空").max(50),
      slaveId: z.number().int().min(0).max(255).default(1),
      note: z.string().max(200).default(""),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const values = {
        floorId: args.floorId, hostId: args.hostId, name: args.name,
        slaveId: args.slaveId, note: args.note,
      };
      if (args.id) {
        const [before] = await db.select().from(schema.devices)
          .where(eq(schema.devices.id, args.id));
        if (!before) throw new Error("设备不存在");
        await db.update(schema.devices).set(values).where(eq(schema.devices.id, args.id));
        await log(db, "op", `${user.name} 修改设备「${before.name}」`,
          diffText(
            { 名称: before.name, 楼层ID: before.floorId, 主机ID: before.hostId, 从站: before.slaveId },
            { 名称: args.name, 楼层ID: args.floorId, 主机ID: args.hostId, 从站: args.slaveId },
          ));
      } else {
        await db.insert(schema.devices).values(values);
        await log(db, "op", `${user.name} 新建设备「${args.name}」`, `从站 ${args.slaveId}`);
      }
      ctx.invalidateQueries();
      return { ok: true, message: "设备已保存" };
    },
  }),

  deleteDevice: defineAction({
    description: "删除设备（其下有测点时拒绝）。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const pts = await db.select().from(schema.points)
        .where(eq(schema.points.deviceId, args.id));
      if (pts.length > 0) throw new Error(`该设备下还有 ${pts.length} 个测点，请先处理`);
      const [before] = await db.select().from(schema.devices)
        .where(eq(schema.devices.id, args.id));
      await db.delete(schema.devices).where(eq(schema.devices.id, args.id));
      await log(db, "op", `${user.name} 删除设备「${before?.name ?? args.id}」`);
      ctx.invalidateQueries();
      return { ok: true, message: "设备已删除" };
    },
  }),

  savePoint: defineAction({
    description: "新建或修改测点：寄存器地址/报文位置、功能码、大小端字节序、数据类型、倍率、数值偏移、温湿度报警阈值、恢复回差、报警等级。",
    request: z.object({
      id: z.number().optional(),
      deviceId: z.number(),
      name: z.string().trim().min(1, "测点名称不能为空").max(50),
      kind: z.enum(["temperature", "humidity"]),
      registerAddress: z.number().int().min(0).max(65535),
      byteOffset: z.number().int().min(0).max(1).default(0),
      functionCode: z.number().int().default(3),
      byteOrder: z.string().max(4).default("AB"),
      dataType: z.enum(["int16", "uint16", "int32", "uint32", "float32"]).default("int16"),
      scale: z.number().default(0.1),
      offsetValue: z.number().default(0),
      decimals: z.number().int().min(0).max(4).default(1),
      alarmLow: z.number().nullable().default(null),
      alarmHigh: z.number().nullable().default(null),
      hysteresis: z.number().min(0).default(0.5),
      alarmLevel: z.enum(["warn", "general", "severe"]).default("general"),
      warnLow: z.number().nullable().default(null),
      warnHigh: z.number().nullable().default(null),
      severeLow: z.number().nullable().default(null),
      severeHigh: z.number().nullable().default(null),
      validMin: z.number().nullable().default(null),
      validMax: z.number().nullable().default(null),
      confirmCount: z.number().int().min(1).max(10).default(1),
      enabled: z.boolean().default(true),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      if (args.functionCode !== 3 && args.functionCode !== 4) {
        throw new Error("功能码只支持 03（保持寄存器）或 04（输入寄存器）");
      }
      const need = registerCount(args.dataType);
      const validOrders = need === 1 ? ["AB", "BA"] : ["ABCD", "CDAB", "BADC", "DCBA"];
      if (!validOrders.includes(args.byteOrder.toUpperCase())) {
        throw new Error(`${args.dataType} 的字节序应为 ${validOrders.join(" / ")}`);
      }
      if (args.alarmLow !== null && args.alarmHigh !== null && args.alarmLow >= args.alarmHigh) {
        throw new Error("报警下限必须小于上限");
      }
      const highChain: [string, number | null][] = [
        ["预警上限", args.warnHigh], ["一般上限", args.alarmHigh], ["严重上限", args.severeHigh],
      ];
      const lowChain: [string, number | null][] = [
        ["严重下限", args.severeLow], ["一般下限", args.alarmLow], ["预警下限", args.warnLow],
      ];
      for (const chain of [highChain, lowChain]) {
        const present = chain.filter(([, v]) => v !== null) as [string, number][];
        for (let i = 1; i < present.length; i++) {
          if (present[i]![1] <= present[i - 1]![1]) {
            throw new Error(`分级阈值顺序错误：${present[i]![0]} 必须大于 ${present[i - 1]![0]}`);
          }
        }
      }
      if (args.validMin !== null && args.validMax !== null && args.validMin >= args.validMax) {
        throw new Error("合理量程下限必须小于上限");
      }
      const db = ctx.db<typeof schema>();
      const values = {
        deviceId: args.deviceId, name: args.name, kind: args.kind,
        registerAddress: args.registerAddress, byteOffset: args.byteOffset,
        functionCode: args.functionCode,
        byteOrder: args.byteOrder.toUpperCase(), dataType: args.dataType,
        scale: args.scale, offsetValue: args.offsetValue, decimals: args.decimals,
        alarmLow: args.alarmLow, alarmHigh: args.alarmHigh,
        hysteresis: args.hysteresis, alarmLevel: args.alarmLevel,
        warnLow: args.warnLow, warnHigh: args.warnHigh,
        severeLow: args.severeLow, severeHigh: args.severeHigh,
        validMin: args.validMin, validMax: args.validMax,
        confirmCount: args.confirmCount,
        enabled: args.enabled ? 1 : 0,
      };
      if (args.id) {
        const [before] = await db.select().from(schema.points)
          .where(eq(schema.points.id, args.id));
        if (!before) throw new Error("测点不存在");
        await db.update(schema.points)
          .set({ ...values, configVersion: before.configVersion + 1 })
          .where(eq(schema.points.id, args.id));
        await log(db, "op", `${user.name} 修改测点「${before.name}」`,
          diffText(
            { 名称: before.name, 类型: before.kind, 寄存器: before.registerAddress, 功能码: before.functionCode, 字节序: before.byteOrder, 数据类型: before.dataType, 倍率: before.scale, 偏移: before.offsetValue, 下限: before.alarmLow, 上限: before.alarmHigh, 回差: before.hysteresis, 等级: before.alarmLevel },
            { 名称: args.name, 类型: args.kind, 寄存器: args.registerAddress, 功能码: args.functionCode, 字节序: values.byteOrder, 数据类型: args.dataType, 倍率: args.scale, 偏移: args.offsetValue, 下限: args.alarmLow, 上限: args.alarmHigh, 回差: args.hysteresis, 等级: args.alarmLevel },
          ));
      } else {
        await db.insert(schema.points).values(values);
        await log(db, "op", `${user.name} 新建测点「${args.name}」`,
          `${KIND_LABEL[args.kind]} 寄存器 ${args.registerAddress} ${args.dataType} ${values.byteOrder} 倍率 ${args.scale} 偏移 ${args.offsetValue}`);
      }
      ctx.invalidateQueries();
      return { ok: true, message: "测点已保存" };
    },
  }),

  deletePoint: defineAction({
    description: "删除测点及其历史读数与报警记录。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const [before] = await db.select().from(schema.points)
        .where(eq(schema.points.id, args.id));
      await db.batch([
        db.delete(schema.readings).where(eq(schema.readings.pointId, args.id)),
        db.delete(schema.alarms).where(eq(schema.alarms.pointId, args.id)),
        db.delete(schema.points).where(eq(schema.points.id, args.id)),
      ]);
      await log(db, "op", `${user.name} 删除测点「${before?.name ?? args.id}」`);
      ctx.invalidateQueries();
      return { ok: true, message: "测点已删除" };
    },
  }),

  testParse: defineAction({
    description: "测试解析：用输入的寄存器值按测点配置（字节序/数据类型/倍率/偏移）计算结果，不入库、不触发报警。",
    request: z.object({
      registers: z.array(z.number().int().min(0).max(65535)).min(1).max(10),
      dataType: z.enum(["int16", "uint16", "int32", "uint32", "float32"]),
      byteOrder: z.string().max(4),
      scale: z.number(),
      offsetValue: z.number(),
      decimals: z.number().int().min(0).max(4),
      byteOffset: z.number().int().min(0).max(1).default(0),
      validMin: z.number().nullable().default(null),
      validMax: z.number().nullable().default(null),
    }),
    response: z.object({
      ok: z.boolean(), raw: z.number().nullable(), value: z.number().nullable(),
      bytesHex: z.string(), message: z.string(), quality: z.string(),
    }),
    async handler(_ctx, args) {
      const parsed = parseRegisters(args.registers, args);
      if (!parsed) {
        return {
          ok: false, raw: null, value: null, bytesHex: "", quality: "bad_length",
          message: `寄存器个数或字节序与 ${args.dataType} 不匹配（需要 ${registerCount(args.dataType)} 个寄存器）`,
        };
      }
      const allFF = args.registers.slice(0, registerCount(args.dataType))
        .every((r) => (r & 0xffff) === 0xffff);
      const quality = allFF ? "invalid_value"
        : !Number.isFinite(parsed.value) ? "invalid_value"
        : (args.validMin !== null && parsed.value < args.validMin) ||
            (args.validMax !== null && parsed.value > args.validMax)
          ? "out_of_range" : "good";
      return {
        ok: quality === "good", raw: parsed.raw, value: parsed.value,
        bytesHex: parsed.bytesHex, quality,
        message: `原始值 ${parsed.raw} × 倍率 ${args.scale} + 数值偏移 ${args.offsetValue} = ${parsed.value}` +
          ((args.validMin !== null && parsed.value < args.validMin) ||
           (args.validMax !== null && parsed.value > args.validMax)
            ? `；警告：超出合理量程 [${args.validMin ?? "-∞"}, ${args.validMax ?? "+∞"}]，真实采集时会标记数据异常`
            : "") +
          `（测试解析，未入库）`,
      };
    },
  }),

  ingestRegisters: defineAction({
    description: "写入原始寄存器数据：按主机下各测点配置解析（位置/字节序/倍率/偏移）、入库并判定报警。供外部采集程序或 Muse 写入。",
    request: z.object({
      hostId: z.number(),
      startAddress: z.number().int().min(0).max(65535),
      registers: z.array(z.number().int().min(0).max(65535)).min(1).max(250),
      slaveId: z.number().int().min(0).max(255).nullable().default(null),
    }),
    response: z.object({
      ok: z.boolean(), message: z.string(),
      updated: z.array(z.object({
        pointId: z.number(), name: z.string(), value: z.number(),
      })),
      rejected: z.array(z.object({
        pointId: z.number(), name: z.string(), reason: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [host] = await db.select().from(schema.hosts)
        .where(eq(schema.hosts.id, args.hostId));
      if (!host) throw new Error("主机不存在");
      await requireRole(ctx, "operator");
      const { updated, rejected } = await ingestRegistersCore(
        db, args.hostId, args.startAddress, args.registers, args.slaveId, "ingest",
      );
      const now = new Date();
      await db.update(schema.hosts)
        .set({ lastPollAt: now, lastOkAt: updated.length ? now : host.lastOkAt,
          status: updated.length ? "online" : host.status })
        .where(eq(schema.hosts.id, host.id));
      await log(db, "run",
        `外部写入寄存器：主机「${host.name}」起始 ${args.startAddress} 共 ${args.registers.length} 个，解析更新 ${updated.length} 个测点${rejected.length ? `，异常拒绝 ${rejected.length} 个` : ""}`);
      ctx.invalidateQueries();
      return {
        ok: updated.length > 0,
        message: [
          updated.length ? `已解析更新 ${updated.length} 个测点` : "",
          rejected.length ? `${rejected.length} 个测点数据异常未更新：${rejected.map((r) => r.name).join("、")}` : "",
          !updated.length && !rejected.length ? "没有测点落在该寄存器区间内，请检查测点地址配置" : "",
        ].filter(Boolean).join("；"),
        updated,
        rejected,
      };
    },
  }),

  ingestReading: defineAction({
    description: "直接写入单个测点的已解析读数并判定报警（供外部系统/Muse 写入）。",
    request: z.object({
      pointId: z.number(),
      value: z.number(),
      rawText: z.string().max(100).default(""),
    }),
    response: okOut,
    async handler(ctx, args) {
      await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const [point] = await db.select().from(schema.points)
        .where(eq(schema.points.id, args.pointId));
      if (!point) throw new Error("测点不存在");
      await storeReading(db, point, args.value, args.rawText || "外部写入", "ingest");
      await log(db, "run",
        `外部写入读数：${point.name} = ${args.value}${UNIT[point.kind]}`);
      ctx.invalidateQueries();
      return { ok: true, message: "读数已入库并完成报警判定" };
    },
  }),

  pollHost: defineAction({
    description: "立即对一台主机发起真实 Modbus TCP 轮询（功能码03/04），解析入库并判定报警。",
    request: z.object({ hostId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string(), updated: z.number() }),
    privileged: [privileged.modbusRead],
    async handler(ctx, args) {
      await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const [host] = await db.select().from(schema.hosts)
        .where(eq(schema.hosts.id, args.hostId));
      if (!host) throw new Error("主机不存在");
      const res = await pollHostCore(ctx, host);
      ctx.invalidateQueries();
      return res;
    },
  }),

  pollAllDue: defineAction({
    description: "定时轮询入口：对所有已启用、已配置地址且到达轮询周期的主机发起 Modbus TCP 读取。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(), message: z.string(), polled: z.number(), updated: z.number(),
    }),
    privileged: [privileged.modbusRead],
    async handler(ctx) {
      await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const hosts = await db.select().from(schema.hosts);
      const now = Date.now();
      // 熔断降频：连续失败≥5次，轮询间隔放大4倍；上一轮未完成不堆积（按 lastPollAt 判断到期）
      const due = hosts.filter((host) => {
        if (!host.enabled || !host.ip.trim() || host.connectionMode === "longlink") return false;
        const interval = host.pollIntervalSec * 1000 * (host.failCount >= 5 ? 4 : 1);
        return now - (host.lastPollAt?.getTime() ?? 0) >= interval;
      });
      let polled = 0;
      let updated = 0;
      // 多主机有限并发（3），单主机内部串行隔离
      const queue = [...due];
      const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
        for (;;) {
          const host = queue.shift();
          if (!host) return;
          const res = await pollHostCore(ctx, host);
          polled++;
          updated += res.updated;
        }
      });
      await Promise.all(workers);
      const [simSetting] = await db.select().from(schema.settings)
        .where(eq(schema.settings.key, "sim_mode"));
      if (simSetting?.value === "1") {
        const sim = await simTickCore(ctx);
        updated += sim.updated;
        polled++;
      }
      if (polled > 0) ctx.invalidateQueries();
      return {
        ok: true,
        message: polled ? `已轮询 ${polled} 台主机，更新 ${updated} 个测点` : "没有到期的主机",
        polled, updated,
      };
    },
  }),

  ackAlarm: defineAction({
    description: "确认一条报警（页面弹窗确认后调用）。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const [alarm] = await db.select().from(schema.alarms)
        .where(eq(schema.alarms.id, args.id));
      if (!alarm) throw new Error("报警不存在");
      if (alarm.status === "active") {
        await db.update(schema.alarms)
          .set({ status: "acked", ackedAt: new Date(), ackedBy: user.name })
          .where(eq(schema.alarms.id, args.id));
        await log(db, "alarm", `${user.name} 确认报警 #${args.id}`);
      }
      ctx.invalidateQueries();
      return { ok: true, message: "报警已确认" };
    },
  }),

  listAlarms: defineAction({
    description: "查询报警记录（可按状态筛选），含触发/确认/恢复时间。",
    request: z.object({
      status: z.enum(["all", "active", "acked", "recovered"]).default("all"),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    response: z.object({ alarms: z.array(alarmOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = args.status === "all"
        ? await db.select().from(schema.alarms)
            .orderBy(desc(schema.alarms.triggeredAt)).limit(args.limit)
        : await db.select().from(schema.alarms)
            .where(eq(schema.alarms.status, args.status))
            .orderBy(desc(schema.alarms.triggeredAt)).limit(args.limit);
      return { alarms: await alarmRows(db, rows) };
    },
  }),

  history: defineAction({
    description: "查询历史读数（曲线与导出用）：指定测点与时间范围，返回真实入库数据及最大/最小/平均。",
    request: z.object({
      pointIds: z.array(z.number()).min(1).max(20),
      fromMs: z.number(),
      toMs: z.number(),
      limit: z.number().int().min(1).max(20000).default(5000),
    }),
    response: z.object({
      series: z.array(z.object({
        pointId: z.number(), name: z.string(), kind: z.string(),
        floorName: z.string(),
        points: z.array(z.object({ t: z.number(), v: z.number().nullable() })),
        max: z.number().nullable(), min: z.number().nullable(),
        avg: z.number().nullable(), count: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.readings)
        .where(and(
          inArray(schema.readings.pointId, args.pointIds),
          gte(schema.readings.recordedAt, new Date(args.fromMs)),
          lte(schema.readings.recordedAt, new Date(args.toMs)),
        ))
        .orderBy(asc(schema.readings.recordedAt))
        .limit(args.limit);
      const points = await db.select().from(schema.points);
      const devices = await db.select().from(schema.devices);
      const floors = await db.select().from(schema.floors);
      return {
        series: args.pointIds.map((pid) => {
          const p = points.find((x) => x.id === pid);
          const d = devices.find((x) => x.id === p?.deviceId);
          const f = floors.find((x) => x.id === d?.floorId);
          const mine = rows.filter((r) => r.pointId === pid);
          const good = mine.filter((r) => r.quality === "good");
          const values = good.map((r) => r.value);
          // 曲线抽稀到 ≤600 点；异常值与长时间断点以 null 断开，不连线冒充
          const stride = Math.max(1, Math.ceil(mine.length / 600));
          const pts: { t: number; v: number | null }[] = [];
          let prevT = 0;
          mine.forEach((r, i) => {
            const t = r.recordedAt.getTime();
            if (prevT && t - prevT > 30 * 60 * 1000) pts.push({ t: prevT + 1, v: null });
            prevT = t;
            if (i % stride === 0 || i === mine.length - 1) {
              pts.push({ t, v: r.quality === "good" ? r.value : null });
            }
          });
          return {
            pointId: pid, name: p?.name ?? `测点#${pid}`,
            kind: p?.kind ?? "temperature", floorName: f?.name ?? "",
            points: pts,
            max: values.length ? Math.max(...values) : null,
            min: values.length ? Math.min(...values) : null,
            avg: values.length
              ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100
              : null,
            count: good.length,
          };
        }),
      };
    },
  }),

  listLogs: defineAction({
    description: "查询日志：运行日志 / 报警日志 / 操作日志（配置修改含前后值）。",
    request: z.object({
      category: z.enum(["all", "run", "alarm", "op"]).default("all"),
      limit: z.number().int().min(1).max(500).default(100),
      offset: z.number().int().min(0).default(0),
    }),
    response: z.object({
      logs: z.array(z.object({
        id: z.number(), category: z.string(), level: z.string(),
        message: z.string(), detail: z.string(), createdAt: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = args.category === "all"
        ? await db.select().from(schema.logs)
            .orderBy(desc(schema.logs.id)).limit(args.limit).offset(args.offset)
        : await db.select().from(schema.logs)
            .where(eq(schema.logs.category, args.category))
            .orderBy(desc(schema.logs.id)).limit(args.limit).offset(args.offset);
      return {
        logs: rows.map((l) => ({
          id: l.id, category: l.category, level: l.level, message: l.message,
          detail: l.detail, createdAt: l.createdAt.getTime(),
        })),
      };
    },
  }),

  saveUser: defineAction({
    description: "新建或修改用户与角色（管理员/操作员/只读）。",
    request: z.object({
      id: z.number().optional(),
      name: z.string().trim().min(1, "姓名不能为空").max(50),
      role: z.enum(["admin", "operator", "readonly"]),
      museId: z.string().trim().max(100).default(""),
      enabled: z.boolean().default(true),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const values = { name: args.name, role: args.role, museId: args.museId, enabled: args.enabled ? 1 : 0 };
      if (args.id) {
        await db.update(schema.users).set(values).where(eq(schema.users.id, args.id));
        await log(db, "op", `${user.name} 修改用户「${args.name}」`, `角色 ${args.role}`);
      } else {
        await db.insert(schema.users).values(values);
        await log(db, "op", `${user.name} 新建用户「${args.name}」`, `角色 ${args.role}`);
      }
      ctx.invalidateQueries();
      return { ok: true, message: "用户已保存" };
    },
  }),

  deleteUser: defineAction({
    description: "删除用户。",
    request: z.object({ id: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      const all = await db.select().from(schema.users);
      if (all.length <= 1) throw new Error("至少保留一个用户");
      const [before] = all.filter((u) => u.id === args.id);
      await db.delete(schema.users).where(eq(schema.users.id, args.id));
      await log(db, "op", `${user.name} 删除用户「${before?.name ?? args.id}」`);
      ctx.invalidateQueries();
      return { ok: true, message: "用户已删除" };
    },
  }),

  setCurrentUser: defineAction({
    description: "切换当前操作身份（决定界面与接口的权限）。",
    request: z.object({ userId: z.number() }),
    response: okOut,
    async handler(ctx, args) {
      const identity = await authIdentity(ctx);
      if (!identity.isOwner) throw new Error("只有空间所有者可以切换演示身份");
      const db = ctx.db<typeof schema>();
      const [target] = await db.select().from(schema.users)
        .where(eq(schema.users.id, args.userId));
      if (!target) throw new Error("用户不存在");
      await db.insert(schema.settings)
        .values({ key: "current_user_id", value: String(args.userId) })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: String(args.userId) },
        });
      ctx.invalidateQueries();
      return { ok: true, message: `已切换为「${target.name}」` };
    },
  }),

  saveSettings: defineAction({
    description: "保存系统设置：数据过期判定分钟数。",
    request: z.object({
      staleMinutes: z.number().int().min(1).max(1440),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "admin");
      const db = ctx.db<typeof schema>();
      await db.insert(schema.settings)
        .values({ key: "stale_minutes", value: String(args.staleMinutes) })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: String(args.staleMinutes) },
        });
      await log(db, "op", `${user.name} 修改数据过期判定为 ${args.staleMinutes} 分钟`);
      ctx.invalidateQueries();
      return { ok: true, message: "设置已保存" };
    },
  }),

  setSimScenario: defineAction({
    description: "设置模拟场景（正常/超温/湿度超限/离线/混合）与模拟倍速，并立即模拟一轮。",
    request: z.object({
      scenario: z.enum(["normal", "overtemp", "humidity", "offline", "mixed"]),
      speed: z.number().int().min(1).max(60).default(1),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      await setSetting(db, "sim_scenario", args.scenario);
      await setSetting(db, "sim_speed", String(args.speed));
      await setSetting(db, "sim_mode", "1");
      await log(db, "op", `${user.name} 设置模拟场景=${args.scenario} 倍速=${args.speed}x`);
      const sim = await simTickCore(ctx);
      ctx.invalidateQueries();
      return { ok: true, message: `模拟场景已切换；${sim.message}` };
    },
  }),

  logExport: defineAction({
    description: "记录一次数据导出到操作日志（导出范围与筛选一致性由界面保证）。",
    request: z.object({
      format: z.string().max(20),
      detail: z.string().max(200),
    }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      await log(db, "op", `${user.name} 导出历史数据（${args.format}）`, args.detail);
      ctx.invalidateQueries();
      return { ok: true, message: "导出已记录" };
    },
  }),

  seedExample: defineAction({
    description: "预置一套标注为「示例」的楼层/主机/设备/测点配置，方便演示，可编辑可删除。",
    request: z.object({}),
    response: okOut,
    async handler(ctx) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.hosts)
        .where(eq(schema.hosts.example, 1));
      if (existing.length > 0) return { ok: true, message: "示例配置已存在，未重复创建" };
      const [host] = await db.insert(schema.hosts).values({
        name: "示例主机（4G）", ip: "", port: 502, network: "4G",
        connectionMode: "longlink", pollIntervalSec: 60, timeoutMs: 3000,
        enabled: 1, example: 1, note: "示例配置，真实接入方式待确认",
      }).returning();
      const floorNames = ["示例-1F", "示例-2F", "示例-3F"];
      for (const [i, fname] of floorNames.entries()) {
        const [floor] = await db.insert(schema.floors)
          .values({ name: fname, sort: i + 1, example: 1, note: "示例楼层" }).returning();
        const [device] = await db.insert(schema.devices).values({
          floorId: floor!.id, hostId: host!.id,
          name: `${fname} 温湿度采集器`, slaveId: i + 1, example: 1,
        }).returning();
        await db.insert(schema.points).values([
          {
            deviceId: device!.id, name: `${fname} 温度`, kind: "temperature",
            registerAddress: 0, byteOffset: 0, functionCode: 3, byteOrder: "AB",
            dataType: "int16", scale: 0.1, offsetValue: 0, decimals: 1,
            alarmLow: 5, alarmHigh: 29, warnHigh: 27, severeHigh: 32,
            hysteresis: 0.5, alarmLevel: "general", confirmCount: 3,
            validMin: -40, validMax: 80, example: 1,
          },
          {
            deviceId: device!.id, name: `${fname} 湿度`, kind: "humidity",
            registerAddress: 1, byteOffset: 0, functionCode: 3, byteOrder: "AB",
            dataType: "uint16", scale: 0.1, offsetValue: 0, decimals: 1,
            alarmLow: 20, alarmHigh: 75, warnHigh: 70, severeHigh: 85,
            hysteresis: 2, alarmLevel: "general", confirmCount: 3,
            validMin: 0, validMax: 100, example: 1,
          },
        ]);
      }
      await log(db, "op", `${user.name} 预置示例配置（3层示例楼层/示例主机/6个测点）`);
      ctx.invalidateQueries();
      return { ok: true, message: "示例配置已创建（均标注示例，可编辑删除）" };
    },
  }),

  setSimMode: defineAction({
    description: "开关模拟模式。开启后按测点配置生成模拟读数走完整链路，数据明确标注模拟；关闭后回到真实待接入状态。",
    request: z.object({ enabled: z.boolean() }),
    response: okOut,
    async handler(ctx, args) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      await setSetting(db, "sim_mode", args.enabled ? "1" : "0");
      await log(db, "op", `${user.name} ${args.enabled ? "开启" : "关闭"}模拟模式`);
      let message = args.enabled ? "模拟模式已开启" : "模拟模式已关闭，回到真实待接入状态";
      if (args.enabled) {
        const sim = await simTickCore(ctx);
        message += `；${sim.message}`;
      }
      ctx.invalidateQueries();
      return { ok: true, message };
    },
  }),

  setSimOffline: defineAction({
    description: "模拟主机离线演示开关（仅模拟模式下生效）。",
    request: z.object({ enabled: z.boolean() }),
    response: okOut,
    async handler(ctx, args) {
      await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      await setSetting(db, "sim_offline", args.enabled ? "1" : "0");
      if (args.enabled) await simTickCore(ctx);
      ctx.invalidateQueries();
      return { ok: true, message: args.enabled ? "已模拟示例主机离线" : "已恢复模拟在线" };
    },
  }),

  simTick: defineAction({
    description: "立即执行一轮模拟轮询（仅模拟模式开启时有效），生成标注为模拟的读数并判定报警。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), message: z.string(), updated: z.number() }),
    async handler(ctx) {
      await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      const [sim] = await db.select().from(schema.settings)
        .where(eq(schema.settings.key, "sim_mode"));
      if (sim?.value !== "1") {
        return { ok: false, message: "模拟模式未开启", updated: 0 };
      }
      const res = await simTickCore(ctx);
      ctx.invalidateQueries();
      return { ok: true, ...res };
    },
  }),

  clearSimData: defineAction({
    description: "清除全部模拟数据（模拟读数与模拟报警），测点最新值回到无数据/真实状态。",
    request: z.object({}),
    response: okOut,
    async handler(ctx) {
      const user = await requireRole(ctx, "operator");
      const db = ctx.db<typeof schema>();
      await db.delete(schema.readings).where(eq(schema.readings.source, "sim"));
      await db.delete(schema.alarms).where(eq(schema.alarms.source, "sim"));
      const points = await db.select().from(schema.points)
        .where(eq(schema.points.lastSource, "sim"));
      for (const p of points) {
        await db.update(schema.points)
          .set({ lastValue: null, lastRaw: "", lastReadAt: null,
            lastSource: "", lastQuality: "none", breachStreak: 0, breachKey: "" })
          .where(eq(schema.points.id, p.id));
      }
      const hosts = await db.select().from(schema.hosts)
        .where(eq(schema.hosts.example, 1));
      for (const h of hosts) {
        await db.update(schema.hosts)
          .set({ status: "unconfigured", lastPollAt: null, lastOkAt: null,
            failCount: 0, lastError: "" })
          .where(eq(schema.hosts.id, h.id));
      }
      await log(db, "op", `${user.name} 清除全部模拟数据`);
      ctx.invalidateQueries();
      return { ok: true, message: "模拟数据已清除" };
    },
  }),
} satisfies ActionsModule;
