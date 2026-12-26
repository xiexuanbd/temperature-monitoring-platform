import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  CartesianGrid, Legend, Line, LineChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from "recharts";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type Floor = State["floors"][number];
type Host = State["hosts"][number];
type Device = State["devices"][number];
type Point = State["points"][number];
type Alarm = State["activeAlarms"][number];

const LEVEL: Record<string, { label: string; color: string }> = {
  warn: { label: "预警", color: "var(--amber)" },
  general: { label: "一般", color: "#ff8b3d" },
  severe: { label: "严重", color: "var(--red)" },
};
const ROLE: Record<string, string> = {
  admin: "管理员", operator: "操作员", readonly: "只读",
};
const CONN: Record<string, string> = {
  direct: "直连公网IP/DDNS", vpn: "VPN专网", longlink: "主机主动长连接",
};
const unit = (kind: string) => (kind === "temperature" ? "℃" : "%RH");
const kindLabel = (kind: string) => (kind === "temperature" ? "温度" : "湿度");

function fmtTime(ms: number | null) {
  if (!ms) return "—";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function ago(ms: number | null, now: number) {
  if (!ms) return "从未读取";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  return `${Math.floor(s / 3600)}小时前`;
}

const NAV = [
  ["monitor", "实时监控"], ["floors", "楼层管理"], ["devices", "设备/主机"],
  ["points", "测点配置"], ["modbus", "Modbus配置"], ["alarms", "报警中心"],
  ["history", "历史曲线"], ["logs", "日志"], ["settings", "系统设置"],
] as const;
type Section = (typeof NAV)[number][0];

export function App() {
  const queryClient = useQueryClient();
  const [section, setSection] = useState<Section>("monitor");
  const [notice, setNotice] = useState("");
  // 大屏展示：TV 设备打开直接进大屏；手机/电脑点入口进入（1920×1080 等比缩放，不重排）
  const [bigScreen, setBigScreen] = useState(
    () => document.documentElement.dataset.hatchTarget === "tv",
  );
  const openBigScreen = () => {
    setBigScreen(true);
    try {
      const p = document.documentElement.requestFullscreen?.();
      if (p) p.catch(() => {});
    } catch { /* 全屏 API 不可用时仍全屏覆盖展示 */ }
  };
  const closeBigScreen = () => {
    setBigScreen(false);
    try {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    } catch { /* ignore */ }
  };
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    refetchInterval: 15000,
  });
  const data = state.data;
  const invalidate = () => queryClient.invalidateQueries();

  const simTick = useMutation({
    mutationFn: () => api.simTick({}),
    onSuccess: invalidate,
    onError: () => {},
  });
  const simOn = data?.simMode ?? false;
  useEffect(() => {
    if (!simOn) return;
    const timer = setInterval(() => simTick.mutate(), 20000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simOn]);

  // 报警弹窗：未确认报警合并一个弹窗，去重（同一报警只弹一次，确认后不再弹）
  const [popupAlarms, setPopupAlarms] = useState<Alarm[]>([]);
  const seenRef = useRef<Map<number, number>>(new Map());
  useEffect(() => {
    if (!data) return;
    const rank = (l: string) => ({ severe: 3, general: 2, warn: 1 }[l] ?? 0);
    // 仅新触发或升级（高于已见等级）才弹窗；降级/恢复不弹
    const fresh = data.activeAlarms.filter(
      (a) => a.status === "active" && rank(a.level) > (seenRef.current.get(a.id) ?? 0),
    );
    if (fresh.length > 0) {
      fresh.forEach((a) => seenRef.current.set(a.id, rank(a.level)));
      setPopupAlarms((prev) => {
        const merged = new Map(prev.map((p) => [p.id, p]));
        fresh.forEach((f) => merged.set(f.id, f));
        return [...merged.values()]
          .sort((x, y) => rank(y.level) - rank(x.level))
          .slice(0, 10);
      });
    }
  }, [data]);

  const ack = useMutation({
    mutationFn: (id: number) => api.ackAlarm({ id }),
    onSuccess: (_r, id) => {
      setPopupAlarms((prev) => prev.filter((a) => a.id !== id));
      invalidate();
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : "确认失败"),
  });

  if (state.isPending) {
    return <div className="min-h-screen bg-[var(--bg)] p-6 text-[var(--dim)]">加载中…</div>;
  }
  if (state.error || !data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] p-6">
        <p className="text-[var(--red)]">加载失败：{String(state.error)}</p>
        <button className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-[var(--on-accent)]"
          onClick={() => state.refetch()}>重试</button>
      </div>
    );
  }

  const unacked = data.activeAlarms.filter((a) => a.status === "active").length;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {!bigScreen && (
      <div className="mx-auto flex max-w-[1400px]">
        {/* 左侧导航（桌面） */}
        <aside className="sticky top-0 hidden h-screen w-48 shrink-0 flex-col border-r border-[var(--border)] px-3 py-5 md:flex">
          <div className="px-2 pb-4">
            <div className="text-base font-bold">温度监管云平台</div>
            <div className="mt-1 text-xs text-[var(--dim)]">
              {data.currentName} · {ROLE[data.currentRole] ?? ""}
            </div>
          </div>
          <nav className="flex flex-col gap-1" aria-label="主导航">
            {NAV.map(([key, label]) => (
              <button key={key} onClick={() => setSection(key)}
                aria-current={section === key ? "page" : undefined}
                className={`flex items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm ${
                  section === key
                    ? "bg-[var(--surface2)] font-semibold text-[var(--accent)]"
                    : "text-[var(--dim)] hover:text-[var(--text)]"
                }`}>
                {label}
                {key === "alarms" && unacked > 0 && (
                  <span className="alarm-pulse rounded-full bg-[var(--red)] px-2 py-0.5 text-xs font-bold text-white">
                    {unacked}
                  </span>
                )}
              </button>
            ))}
          </nav>
          <button onClick={openBigScreen}
            className="mt-4 rounded-xl bg-[var(--accent)] px-3 py-3 text-sm font-bold text-[var(--on-accent)]">
            🖥 大屏展示
          </button>
          <div className="mt-auto px-2 text-xs leading-5 text-[var(--dim)]">
            主机 4G 联网 · Modbus TCP
            <br />云平台定时轮询读取
          </div>
        </aside>

        <main className="min-w-0 flex-1 px-4 pb-24 pt-4 md:px-6 md:pb-10">
          {/* 移动端导航 */}
          <div className="mb-3 flex items-center justify-between md:hidden">
            <div className="font-bold">温度监管云平台</div>
            <div className="text-xs text-[var(--dim)]">
              {data.currentName} · {ROLE[data.currentRole] ?? ""}
            </div>
          </div>
          <button onClick={openBigScreen}
            className="mb-3 w-full rounded-xl bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] md:hidden">
            🖥 大屏展示（横屏看完整大屏）
          </button>
          <nav className="mb-4 flex flex-wrap gap-1.5 md:hidden" aria-label="主导航">
            {NAV.map(([key, label]) => (
              <button key={key} onClick={() => setSection(key)}
                className={`rounded-full px-3 py-1.5 text-sm ${
                  section === key
                    ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                    : "bg-[var(--surface)] text-[var(--dim)]"
                }`}>
                {label}
                {key === "alarms" && unacked > 0 ? ` (${unacked})` : ""}
              </button>
            ))}
          </nav>

          {data.simMode && (
            <div className="mb-4 rounded-xl border border-[var(--amber)] bg-[#2a2110] px-4 py-3 text-sm text-[#ffd98a]"
              role="status">
              <strong>模拟模式开启中</strong>：当前读数、报警与曲线均为模拟数据，不是真实采集。
              {data.simOffline && "（正在模拟示例主机离线）"}
              关闭模拟并清除模拟数据后回到真实待接入状态。
            </div>
          )}
          {notice && (
            <div className="mb-4 flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm" role="status">
              <span>{notice}</span>
              <button aria-label="关闭提示" className="px-2 text-[var(--dim)]"
                onClick={() => setNotice("")}>✕</button>
            </div>
          )}

          {section === "monitor" && <Monitor data={data} go={setSection} setNotice={setNotice} />}
          {section === "floors" && <Floors data={data} setNotice={setNotice} />}
          {section === "devices" && <Devices data={data} setNotice={setNotice} />}
          {section === "points" && <Points data={data} setNotice={setNotice} />}
          {section === "modbus" && <Modbus data={data} setNotice={setNotice} />}
          {section === "alarms" && <Alarms data={data} setNotice={setNotice} />}
          {section === "history" && <History data={data} />}
          {section === "logs" && <Logs />}
          {section === "settings" && <Settings data={data} setNotice={setNotice} />}
        </main>
      </div>
      )}

      {bigScreen && <BigScreen data={data} onClose={closeBigScreen} />}

      {/* 分级报警弹窗（合并去重） */}
      {popupAlarms.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center"
          role="alertdialog" aria-label="报警弹窗">
          <div className="w-full max-w-md rounded-2xl border border-[var(--red)] bg-[var(--surface)] p-5 pb-safe">
            <div className="mb-3 flex items-center gap-2">
              <span className="alarm-pulse inline-block h-3 w-3 rounded-full bg-[var(--red)]" />
              <h2 className="text-lg font-bold">报警提醒（{popupAlarms.length} 条）</h2>
              {data.simMode && <Badge color="var(--amber)">模拟</Badge>}
            </div>
            <div className="max-h-[50vh] space-y-2 overflow-y-auto">
              {popupAlarms.map((a) => (
                <div key={a.id} className="rounded-xl bg-[var(--surface2)] px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold" style={{ color: LEVEL[a.level]?.color }}>
                      {LEVEL[a.level]?.label}报警
                      {a.source === "sim" && <span className="ml-1 text-xs text-[#ffd98a]">[模拟]</span>}
                    </span>
                    <span className="text-xs text-[var(--dim)]">{fmtTime(a.triggeredAt)}</span>
                  </div>
                  <div className="mt-1 text-sm">
                    {a.floorName} {a.pointName}：<span className="mono font-bold">{a.value}{unit(a.kind)}</span>
                    {a.direction === "high" ? " 高于上限 " : " 低于下限 "}
                    <span className="mono">{a.threshold}{unit(a.kind)}</span>
                  </div>
                  <button className="mt-2 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--on-accent)]"
                    disabled={ack.isPending} onClick={() => ack.mutate(a.id)}>
                    确认报警
                  </button>
                </div>
              ))}
            </div>
            <button className="mt-4 w-full rounded-lg border border-[var(--border)] py-2 text-sm text-[var(--dim)]"
              onClick={() => setPopupAlarms([])}>
              稍后处理（报警仍保留在报警中心）
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 通用小组件 ----------
function Badge({ children, color }: { children: ReactNode; color?: string }) {
  return (
    <span className="inline-block rounded-full border px-2 py-0.5 text-xs"
      style={{ color: color ?? "var(--dim)", borderColor: color ?? "var(--border)" }}>
      {children}
    </span>
  );
}

function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 ${className}`}>
      {children}
    </div>
  );
}

function Btn({ children, onClick, kind = "ghost", disabled, confirmText }: {
  children: ReactNode; onClick?: () => void;
  kind?: "primary" | "ghost" | "danger"; disabled?: boolean; confirmText?: string;
}) {
  const [arming, setArming] = useState(false);
  const cls = kind === "primary"
    ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
    : kind === "danger"
      ? "border border-[var(--red)] text-[var(--red)]"
      : "border border-[var(--border)] text-[var(--text)]";
  return (
    <button
      onClick={() => {
        if (confirmText && !arming) { setArming(true); return; }
        setArming(false);
        onClick?.();
      }}
      onBlur={() => setArming(false)}
      disabled={disabled}
      className={`rounded-lg px-3 py-1.5 text-sm disabled:opacity-50 ${arming ? "border border-[var(--red)] bg-[var(--red)] font-semibold text-white" : cls}`}>
      {arming ? confirmText : children}
    </button>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-[var(--dim)]">{label}</span>
      {children}
    </label>
  );
}

function Modal({ title, children, onClose }: {
  title: string; children: ReactNode; onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/60 sm:items-center sm:p-4">
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-[var(--surface)] p-5 pb-safe sm:rounded-2xl"
        role="dialog" aria-label={title}>
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-bold">{title}</h3>
          <button aria-label="关闭" className="px-2 text-[var(--dim)]" onClick={onClose}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Empty({ title, hint, action }: { title: string; hint: string; action?: ReactNode }) {
  return (
    <Card className="py-10 text-center">
      <div className="text-base font-semibold">{title}</div>
      <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[var(--dim)]">{hint}</p>
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </Card>
  );
}

function useSave(setNotice: (s: string) => void, onDone?: () => void) {
  const queryClient = useQueryClient();
  return {
    onSuccess: (r: { message: string }) => {
      setNotice(r.message);
      queryClient.invalidateQueries();
      onDone?.();
    },
    onError: (e: unknown) => setNotice(e instanceof Error ? e.message : "操作失败"),
  };
}

const numOrNull = (s: string) => (s.trim() === "" ? null : Number(s));

// ---------- 大屏展示（1920×1080 画布等比缩放，任意屏幕不重排） ----------
const BS_W = 1920;
const BS_H = 1080;
const BS_COLORS = ["#2dd4bf", "#4da3ff", "#ffb224", "#ff8b3d", "#c084fc", "#34d399"];

function BigScreen({ data, onClose }: { data: State; onClose: () => void }) {
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    const t = setInterval(() => setNow(new Date()), 1000);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey);
      clearInterval(t);
    };
  }, [onClose]);

  const scale = Math.min(vp.w / BS_W, vp.h / BS_H);
  const portrait = vp.h > vp.w;

  const tempPoints = data.points.filter((p) => p.kind === "temperature").slice(0, 4);
  const chartIds = tempPoints.map((p) => p.id);
  const history = useQuery({
    queryKey: ["bigscreen-history", chartIds.join(",")],
    queryFn: () => api.history({
      pointIds: chartIds, fromMs: Date.now() - 6 * 3600000, toMs: Date.now(), limit: 5000,
    }),
    enabled: chartIds.length > 0,
    refetchInterval: 30000,
  });
  const chartData = useMemo(() => {
    const byTime = new Map<number, Record<string, number | null>>();
    for (const s of history.data?.series ?? []) {
      for (const pt of s.points) {
        const row = byTime.get(pt.t) ?? { t: pt.t };
        row[`p${s.pointId}`] = pt.v;
        byTime.set(pt.t, row);
      }
    }
    return [...byTime.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  }, [history.data]);

  const onlineHosts = data.hosts.filter((h) => h.status === "online").length;
  const unacked = data.activeAlarms.filter((a) => a.status === "active");
  const cols = data.floors.length <= 2 ? 2 : data.floors.length <= 6 ? 3 : 4;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const clock = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`;
  const panel = "rounded-2xl border border-[#1f4a63] bg-[#0d1f31]/90 shadow-[0_0_24px_rgba(45,212,191,0.12)]";

  return (
    <div className="fixed inset-0 z-40 overflow-hidden bg-black" role="dialog" aria-label="大屏展示">
      {portrait && (
        <div className="absolute inset-x-0 top-0 z-10 bg-[#2a2110] px-4 py-2 text-center text-sm font-semibold text-[#ffd98a]">
          请横屏查看大屏（竖屏已等比缩小展示完整大屏布局）
        </div>
      )}
      <div
        className="absolute left-1/2 top-1/2 origin-center text-[#dcebf5]"
        style={{
          width: BS_W, height: BS_H,
          transform: `translate(-50%, -50%) scale(${scale})`,
          background: "radial-gradient(1200px 600px at 50% -10%, #14334d 0%, #08141f 55%, #050d16 100%)",
          padding: "60px 100px",
          display: "flex", flexDirection: "column", gap: 22,
        }}>
        {/* 顶部标题栏 */}
        <header className="flex items-center gap-6">
          <div className="h-px flex-1 bg-gradient-to-r from-transparent to-[#2dd4bf]" />
          <h1 className="text-[44px] font-bold tracking-[0.2em] text-white"
            style={{ textShadow: "0 0 24px rgba(45,212,191,0.65)" }}>
            温度监管云平台
          </h1>
          {data.simMode && (
            <span className="rounded-full border border-[#ffb224] px-4 py-1 text-xl font-bold text-[#ffd98a]">
              模拟数据
            </span>
          )}
          <div className="h-px flex-1 bg-gradient-to-l from-transparent to-[#2dd4bf]" />
          <div className="mono text-2xl text-[#8fe6f2]">{clock}</div>
          <button onClick={onClose} autoFocus
            className="rounded-xl border border-[#2dd4bf] px-5 py-2 text-xl font-semibold text-[#2dd4bf] focus:bg-[#2dd4bf] focus:text-[#04241f]">
            ✕ 退出大屏
          </button>
        </header>

        {unacked.length > 0 && (
          <div className="alarm-pulse rounded-xl border border-[#ff4d5e] bg-[#3a0f16] px-6 py-3 text-center text-2xl font-bold text-[#ffb3ba]">
            ⚠ 当前 {unacked.length} 条未确认报警：{unacked.slice(0, 3).map((a) =>
              `${a.floorName} ${a.pointName} ${a.value}${unit(a.kind)}（${LEVEL[a.level]?.label}）`).join("　")}
          </div>
        )}

        {data.floors.length === 0 ? (
          <div className={`${panel} flex flex-1 flex-col items-center justify-center gap-4`}>
            <div className="text-4xl font-bold">待接入</div>
            <p className="max-w-[900px] text-center text-2xl leading-relaxed text-[#7e97ab]">
              还没有楼层与测点数据。退出大屏后在「实时监控」预置示例配置并开启模拟模式，
              即可预览大屏效果；真实接入后这里显示真实采集数据。
            </p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 gap-[22px]">
            {/* 左：楼层卡片 + 曲线 */}
            <div className="flex min-w-0 flex-1 flex-col gap-[22px]">
              <div className="grid min-h-0 flex-1 gap-[22px]"
                style={{ gridTemplateColumns: `repeat(${cols}, minmax(0,1fr))` }}>
                {data.floors.map((floor) => {
                  const pts = data.points.filter((p) => p.floorId === floor.id);
                  const floorAlarms = data.activeAlarms.filter((a) => pts.some((p) => p.id === a.pointId));
                  const worst = [...floorAlarms].sort((a, b) =>
                    ({ severe: 3, general: 2, warn: 1 }[b.level] ?? 0) -
                    ({ severe: 3, general: 2, warn: 1 }[a.level] ?? 0))[0];
                  const anyStale = pts.some((p) => pointState(p, data).stale && p.lastValue !== null);
                  const border = worst ? LEVEL[worst.level]?.color : anyStale ? "#3a4a5a" : "#1f4a63";
                  return (
                    <section key={floor.id} className={`${panel} overflow-hidden p-6`}
                      style={{ borderColor: border, boxShadow: worst ? `0 0 32px ${border}55` : undefined }}>
                      <div className="mb-4 flex items-center gap-3">
                        <h2 className="text-[32px] font-bold text-white">{floor.name}</h2>
                        {floor.example && <span className="rounded-full border border-[#3a5a74] px-3 py-0.5 text-base text-[#7e97ab]">示例</span>}
                        <span className="ml-auto rounded-full px-4 py-1 text-lg font-bold"
                          style={{
                            color: worst ? "#fff" : anyStale ? "#9fb4c4" : "#34d399",
                            background: worst ? border : "rgba(52,211,153,0.12)",
                          }}>
                          {worst ? `${LEVEL[worst.level]?.label}报警` : anyStale ? "离线/数据过期" : pts.length ? "正常" : "无测点"}
                        </span>
                      </div>
                      <div className="space-y-4">
                        {pts.slice(0, 6).map((p) => {
                          const { stale, alarm } = pointState(p, data);
                          return (
                            <div key={p.id} className="flex items-end justify-between gap-4 rounded-xl bg-[#0a1a29] px-5 py-3">
                              <div>
                                <div className="text-xl text-[#9fb4c4]">
                                  {p.name}{p.lastSource === "sim" && <span className="ml-2 text-[#ffd98a]">模拟</span>}
                                </div>
                                <div className="mt-1 text-base text-[#5f7a90]">
                                  {kindLabel(p.kind)} · {ago(p.lastReadAt, data.serverNow)}
                                  {stale && p.lastValue !== null ? " · 数据过期" : ""}
                                </div>
                              </div>
                              {p.lastQuality === "bad" ? (
                                <div className="text-3xl font-bold text-[#ffb224]">数据异常</div>
                              ) : p.lastValue === null ? (
                                <div className="text-3xl text-[#5f7a90]">暂无数据</div>
                              ) : (
                                <div className="mono text-[56px] font-bold leading-none"
                                  style={{
                                    color: alarm ? LEVEL[alarm.level]?.color
                                      : p.kind === "temperature" ? "#2dd4bf" : "#4da3ff",
                                    opacity: stale ? 0.45 : 1,
                                    textShadow: "0 0 18px rgba(45,212,191,0.35)",
                                  }}>
                                  {p.lastValue.toFixed(p.decimals)}
                                  <span className="ml-1 text-2xl font-normal">{unit(p.kind)}</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {pts.length > 6 && (
                          <div className="text-lg text-[#7e97ab]">另有 {pts.length - 6} 个测点…</div>
                        )}
                        {pts.length === 0 && <div className="text-xl text-[#7e97ab]">该楼层暂无测点</div>}
                      </div>
                    </section>
                  );
                })}
              </div>

              {/* 历史曲线 */}
              <section className={`${panel} shrink-0 p-6`} style={{ height: 330 }}>
                <div className="mb-2 flex items-center gap-4">
                  <h2 className="text-2xl font-bold text-white">温度历史曲线（近 6 小时）</h2>
                  {data.simMode && <span className="text-lg text-[#ffd98a]">模拟数据</span>}
                </div>
                {chartData.length === 0 ? (
                  <div className="flex h-[240px] items-center justify-center text-xl text-[#7e97ab]">
                    暂无历史数据{data.simMode ? "，模拟运行一会儿后出现曲线" : "，真实采集入库后显示"}
                  </div>
                ) : (
                  <LineChart width={1190} height={252} data={chartData}
                    margin={{ top: 8, right: 24, bottom: 4, left: 8 }}>
                    <CartesianGrid stroke="#1f3a52" />
                    <XAxis dataKey="t" tick={{ fill: "#7e97ab", fontSize: 16 }}
                      tickFormatter={(t: number) => {
                        const d = new Date(t);
                        return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
                      }} />
                    <YAxis tick={{ fill: "#7e97ab", fontSize: 16 }} unit="℃" width={70} />
                    <Tooltip
                      contentStyle={{ background: "#122233", border: "1px solid #1f4a63", fontSize: 16 }}
                      labelFormatter={(t) => fmtTime(Number(t))} />
                    <Legend wrapperStyle={{ fontSize: 18 }} />
                    {(history.data?.series ?? []).map((s, i) => (
                      <Line key={s.pointId} type="monotone" dataKey={`p${s.pointId}`}
                        name={`${s.floorName} ${s.name}`} stroke={BS_COLORS[i % BS_COLORS.length]}
                        strokeWidth={3} dot={false} connectNulls />
                    ))}
                  </LineChart>
                )}
              </section>
            </div>

            {/* 右：统计 + 报警 + 主机 */}
            <aside className="flex w-[440px] shrink-0 flex-col gap-[22px]">
              <section className={`${panel} grid grid-cols-3 gap-2 p-6 text-center`}>
                {[
                  ["测点总数", String(data.points.length), "#fff"],
                  ["主机在线", `${onlineHosts}/${data.hosts.length}`, "#34d399"],
                  ["报警中", String(data.activeAlarms.length),
                    data.activeAlarms.length ? "#ff4d5e" : "#fff"],
                ].map(([label, value, color]) => (
                  <div key={label}>
                    <div className="mono text-[44px] font-bold leading-none" style={{ color }}>{value}</div>
                    <div className="mt-2 text-lg text-[#7e97ab]">{label}</div>
                  </div>
                ))}
              </section>

              <section className={`${panel} flex min-h-0 flex-1 flex-col p-6`}>
                <h2 className="mb-4 text-2xl font-bold text-white">
                  报警列表
                  {unacked.length > 0 && <span className="ml-3 text-[#ff4d5e]">未确认 {unacked.length}</span>}
                </h2>
                {data.activeAlarms.length === 0 ? (
                  <div className="flex flex-1 items-center justify-center text-xl text-[#34d399]">
                    ✓ 当前无报警
                  </div>
                ) : (
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <div className={data.activeAlarms.length > 5 ? "bigscreen-scroll space-y-3" : "space-y-3"}>
                      {[...data.activeAlarms, ...(data.activeAlarms.length > 5 ? data.activeAlarms : [])]
                        .map((a, i) => (
                          <div key={`${a.id}-${i}`} className="rounded-xl bg-[#0a1a29] px-4 py-3"
                            style={{ borderLeft: `6px solid ${LEVEL[a.level]?.color}` }}>
                            <div className="flex items-center justify-between text-lg">
                              <span className="font-bold" style={{ color: LEVEL[a.level]?.color }}>
                                {LEVEL[a.level]?.label}报警{a.source === "sim" ? "（模拟）" : ""}
                              </span>
                              <span className="text-base text-[#7e97ab]">{fmtTime(a.triggeredAt)}</span>
                            </div>
                            <div className="mt-1 text-xl">
                              {a.floorName} {a.pointName}：
                              <span className="mono font-bold">{a.value}{unit(a.kind)}</span>
                              {a.direction === "high" ? " 高于 " : " 低于 "}
                              <span className="mono">{a.threshold}{unit(a.kind)}</span>
                              {a.status === "acked" && <span className="text-[#7e97ab]">（已确认）</span>}
                            </div>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </section>

              <section className={`${panel} shrink-0 p-6`}>
                <h2 className="mb-3 text-2xl font-bold text-white">主机状态</h2>
                <div className="space-y-2">
                  {data.hosts.slice(0, 5).map((h) => (
                    <div key={h.id} className="flex items-center gap-3 text-xl">
                      <span className="inline-block h-3.5 w-3.5 rounded-full"
                        style={{ background: h.status === "online" ? "#34d399" : h.status === "offline" ? "#ff4d5e" : "#7e97ab" }} />
                      <span>{h.name}{h.example ? "（示例）" : ""}</span>
                      <span className="ml-auto text-lg text-[#7e97ab]">
                        {h.status === "online" ? "在线" : h.status === "offline" ? "离线" : "待接入"}
                        {" · "}{h.network} · 轮询 {h.pollIntervalSec}s
                      </span>
                    </div>
                  ))}
                  {data.hosts.length === 0 && <div className="text-xl text-[#7e97ab]">暂无主机，待接入</div>}
                </div>
                <div className="mt-4 text-base text-[#5f7a90]">
                  数据自动刷新 · {data.simMode ? "当前为模拟数据，不是真实采集" : "云平台定时轮询读取"}
                </div>
              </section>
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 实时监控 ----------
function pointState(p: Point, data: State) {
  const stale = !p.lastReadAt ||
    data.serverNow - p.lastReadAt > data.staleMinutes * 60000;
  const alarm = data.activeAlarms.find((a) => a.pointId === p.id);
  return { stale, alarm };
}

function Monitor({ data, go, setNotice }: {
  data: State; go: (s: Section) => void; setNotice: (s: string) => void;
}) {
  const seed = useMutation({ mutationFn: () => api.seedExample({}), ...useSave(setNotice) });
  const sim = useMutation({
    mutationFn: (enabled: boolean) => api.setSimMode({ enabled }),
    ...useSave(setNotice),
  });
  const onlineHosts = data.hosts.filter((h) => h.status === "online").length;
  const alarmPoints = new Set(data.activeAlarms.map((a) => a.pointId)).size;

  if (data.floors.length === 0) {
    return (
      <div>
        <h2 className="mb-4 text-xl font-bold">实时监控</h2>
        <Empty
          title="还没有任何楼层与测点"
          hint="真实接入前先建楼层、主机、设备与测点；也可以先预置一套标注为「示例」的配置并开启模拟模式，立刻看到监控、报警弹窗与曲线效果。模拟数据会全程标注，不冒充真实采集。"
          action={<>
            <Btn kind="primary" disabled={seed.isPending} onClick={() => seed.mutate()}>
              预置示例配置
            </Btn>
            <Btn onClick={() => go("floors")}>新建楼层</Btn>
          </>}
        />
      </div>
    );
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">实时监控</h2>
        {data.simMode && <Badge color="var(--amber)">模拟数据</Badge>}
        <div className="ml-auto flex flex-wrap gap-2 text-sm text-[var(--dim)]">
          <span>主机在线 <b className="mono text-[var(--text)]">{onlineHosts}/{data.hosts.length}</b></span>
          <span>测点 <b className="mono text-[var(--text)]">{data.points.length}</b></span>
          <span>报警中 <b className="mono" style={{ color: alarmPoints ? "var(--red)" : "var(--text)" }}>{alarmPoints}</b></span>
        </div>
        {!data.simMode && data.points.length > 0 && (
          <Btn disabled={sim.isPending} onClick={() => sim.mutate(true)}>开启模拟模式</Btn>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {data.floors.map((floor) => {
          const pts = data.points.filter((p) => p.floorId === floor.id);
          const hasAlarm = pts.some((p) => data.activeAlarms.some((a) => a.pointId === p.id));
          const worst = data.activeAlarms
            .filter((a) => pts.some((p) => p.id === a.pointId))
            .sort((a, b) =>
              ({ severe: 3, general: 2, warn: 1 }[b.level] ?? 0) -
              ({ severe: 3, general: 2, warn: 1 }[a.level] ?? 0))[0];
          const anyStale = pts.some((p) => pointState(p, data).stale && p.lastValue !== null);
          const anyBad = pts.some((p) => p.lastQuality === "bad");
          const statusColor = hasAlarm ? LEVEL[worst?.level ?? "general"]?.color
            : anyStale ? "var(--dim)" : anyBad ? "var(--amber)" : "var(--border)";
          const statusLabel = hasAlarm ? `${LEVEL[worst?.level ?? "general"]?.label}报警`
            : anyStale ? "离线/数据过期" : anyBad ? "数据异常" : pts.length ? "正常" : "";
          return (
            <div key={floor.id}
              className="rounded-2xl border bg-[var(--surface)] p-4"
              style={{ borderColor: statusColor, opacity: anyStale && !hasAlarm ? 0.75 : 1 }}>
              <div className="mb-3 flex items-center gap-2">
                <span className="text-base font-bold">{floor.name}</span>
                {floor.example && <Badge>示例</Badge>}
                {statusLabel && <Badge color={statusColor}>{statusLabel}</Badge>}
                <span className="ml-auto text-xs text-[var(--dim)]">{pts.length} 个测点</span>
              </div>
              {pts.length === 0 && (
                <p className="text-sm text-[var(--dim)]">该楼层暂无测点，去「测点配置」添加。</p>
              )}
              <div className="space-y-3">
                {pts.map((p) => {
                  const { stale, alarm } = pointState(p, data);
                  const bad = p.lastQuality === "bad";
                  return (
                    <div key={p.id} className="rounded-xl bg-[var(--surface2)] px-3 py-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-sm text-[var(--dim)]">
                          {p.name}
                          {p.lastSource === "sim" && <span className="ml-1 text-[#ffd98a]">模拟</span>}
                        </span>
                        {bad ? (
                          <span className="text-sm font-semibold text-[var(--amber)]">数据异常</span>
                        ) : p.lastValue === null ? (
                          <span className="text-sm text-[var(--dim)]">暂无数据</span>
                        ) : (
                          <span className="mono text-2xl font-bold"
                            style={{
                              color: alarm ? LEVEL[alarm.level]?.color : "var(--accent)",
                              opacity: stale ? 0.45 : 1,
                            }}>
                            {p.lastValue.toFixed(p.decimals)}
                            <span className="ml-1 text-sm font-normal">{unit(p.kind)}</span>
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-[var(--dim)]">
                        <span>{p.deviceName} · {p.hostName}</span>
                        <span>最后读取 {fmtTime(p.lastReadAt)}（{ago(p.lastReadAt, data.serverNow)}）</span>
                        {stale && p.lastValue !== null && (
                          <span className="font-semibold text-[var(--amber)]">
                            数据过期，上为最后一次值
                          </span>
                        )}
                        {alarm && (
                          <span style={{ color: LEVEL[alarm.level]?.color }}>
                            {LEVEL[alarm.level]?.label}报警 {alarm.direction === "high" ? ">" : "<"} {alarm.threshold}{unit(p.kind)}
                            {alarm.status === "acked" ? "（已确认）" : "（未确认）"}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <h3 className="mb-2 mt-6 text-base font-bold">主机通信状态</h3>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {data.hosts.map((h) => (
          <Card key={h.id}>
            <div className="flex items-center gap-2">
              <span className="inline-block h-2.5 w-2.5 rounded-full"
                style={{
                  background: h.status === "online" ? "var(--green)"
                    : h.status === "offline" ? "var(--red)" : "var(--dim)",
                }} />
              <span className="font-semibold">{h.name}</span>
              {h.example && <Badge>示例</Badge>}
              <span className="ml-auto text-xs text-[var(--dim)]">
                {h.status === "online" ? "在线" : h.status === "offline" ? "离线"
                  : h.status === "unconfigured" ? "待接入" : "未知"}
              </span>
            </div>
            <div className="mt-2 space-y-1 text-xs leading-5 text-[var(--dim)]">
              <div>{h.network} · {CONN[h.connectionMode]} · {h.ip ? `${h.ip}:${h.port}` : "未配置地址"}</div>
              <div>轮询周期 {h.pollIntervalSec}s · 超时 {h.timeoutMs}ms · 重试 {h.retryCount} 次
                {h.failCount >= 5 && <span className="text-[var(--amber)]"> · 连续失败 {h.failCount} 次，已熔断降频</span>}
              </div>
              <div>最后成功 {fmtTime(h.lastOkAt)} · 最后轮询 {fmtTime(h.lastPollAt)}</div>
              {h.lastError && <div className="text-[var(--red)]">{h.lastError}</div>}
            </div>
          </Card>
        ))}
        {data.hosts.length === 0 && <p className="text-sm text-[var(--dim)]">暂无主机。</p>}
      </div>
    </div>
  );
}

// ---------- 楼层管理 ----------
function Floors({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [editing, setEditing] = useState<Floor | null | "new">(null);
  const [name, setName] = useState("");
  const [sort, setSort] = useState("0");
  const [note, setNote] = useState("");
  const save = useMutation({
    mutationFn: () => api.saveFloor({
      id: editing && editing !== "new" ? editing.id : undefined,
      name, sort: Number(sort) || 0, note,
    }),
    ...useSave(setNotice, () => setEditing(null)),
  });
  const del = useMutation({
    mutationFn: (id: number) => api.deleteFloor({ id }), ...useSave(setNotice),
  });
  const open = (f: Floor | "new") => {
    setEditing(f);
    setName(f === "new" ? "" : f.name);
    setSort(f === "new" ? String(data.floors.length + 1) : String(f.sort));
    setNote(f === "new" ? "" : f.note);
  };
  return (
    <div>
      <div className="mb-4 flex items-center">
        <h2 className="text-xl font-bold">楼层管理</h2>
        <span className="ml-3 text-sm text-[var(--dim)]">楼层可自由增删设置</span>
        <div className="ml-auto"><Btn kind="primary" onClick={() => open("new")}>新建楼层</Btn></div>
      </div>
      <div className="space-y-2">
        {data.floors.map((f) => (
          <Card key={f.id} className="flex flex-wrap items-center gap-3 !py-3">
            <span className="font-semibold">{f.name}</span>
            {f.example && <Badge>示例</Badge>}
            <span className="text-sm text-[var(--dim)]">
              排序 {f.sort} · 设备 {data.devices.filter((d) => d.floorId === f.id).length} 台
              · 测点 {data.points.filter((p) => p.floorId === f.id).length} 个
              {f.note && ` · ${f.note}`}
            </span>
            <div className="ml-auto flex gap-2">
              <Btn onClick={() => open(f)}>编辑</Btn>
              <Btn kind="danger" disabled={del.isPending}
                confirmText="确认删除？" onClick={() => del.mutate(f.id)}>
                删除
              </Btn>
            </div>
          </Card>
        ))}
        {data.floors.length === 0 && <Empty title="暂无楼层" hint="点「新建楼层」添加，或在实时监控页预置示例配置。" />}
      </div>
      {editing && (
        <Modal title={editing === "new" ? "新建楼层" : "编辑楼层"} onClose={() => setEditing(null)}>
          <div className="space-y-3">
            <Field label="楼层名称 *"><input {...FIELDS.saveFloor.name} aria-label="楼层名称" value={name} onChange={(e) => setName(e.target.value)} placeholder="如 1F / 仓库二层" /></Field>
            <Field label="排序（小在前）"><input aria-label="排序" type="number" value={sort} onChange={(e) => setSort(e.target.value)} /></Field>
            <Field label="备注"><input {...FIELDS.saveFloor.note} aria-label="备注" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
            <Btn kind="primary" disabled={save.isPending || !name.trim()} onClick={() => save.mutate()}>保存</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- 设备/主机 ----------
function Devices({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [hostEdit, setHostEdit] = useState<Host | null | "new">(null);
  const [devEdit, setDevEdit] = useState<Device | null | "new">(null);
  const [hf, setHf] = useState<Record<string, string>>({});
  const [df, setDf] = useState<Record<string, string>>({});
  const saveHost = useMutation({
    mutationFn: () => api.saveHost({
      id: hostEdit && hostEdit !== "new" ? hostEdit.id : undefined,
      name: hf.name ?? "", ip: hf.ip ?? "", port: Number(hf.port) || 502,
      network: hf.network ?? "4G",
      connectionMode: (hf.connectionMode ?? "direct") as "direct" | "vpn" | "longlink",
      retryCount: Number(hf.retryCount) || 0,
      pollIntervalSec: Number(hf.pollIntervalSec) || 60,
      timeoutMs: Number(hf.timeoutMs) || 3000,
      enabled: hf.enabled !== "0", note: hf.note ?? "",
    }),
    ...useSave(setNotice, () => setHostEdit(null)),
  });
  const delHost = useMutation({ mutationFn: (id: number) => api.deleteHost({ id }), ...useSave(setNotice) });
  const poll = useMutation({ mutationFn: (hostId: number) => api.pollHost({ hostId }), ...useSave(setNotice) });
  const saveDev = useMutation({
    mutationFn: () => api.saveDevice({
      id: devEdit && devEdit !== "new" ? devEdit.id : undefined,
      floorId: Number(df.floorId), hostId: Number(df.hostId),
      name: df.name ?? "", slaveId: Number(df.slaveId) || 1, note: df.note ?? "",
    }),
    ...useSave(setNotice, () => setDevEdit(null)),
  });
  const delDev = useMutation({ mutationFn: (id: number) => api.deleteDevice({ id }), ...useSave(setNotice) });

  const openHost = (h: Host | "new") => {
    setHostEdit(h);
    setHf(h === "new"
      ? { name: "", ip: "", port: "502", network: "4G", connectionMode: "direct", retryCount: "1", pollIntervalSec: "60", timeoutMs: "3000", enabled: "1", note: "" }
      : { name: h.name, ip: h.ip, port: String(h.port), network: h.network, connectionMode: h.connectionMode, retryCount: String(h.retryCount), pollIntervalSec: String(h.pollIntervalSec), timeoutMs: String(h.timeoutMs), enabled: h.enabled ? "1" : "0", note: h.note });
  };
  const openDev = (d: Device | "new") => {
    setDevEdit(d);
    setDf(d === "new"
      ? { name: "", floorId: String(data.floors[0]?.id ?? ""), hostId: String(data.hosts[0]?.id ?? ""), slaveId: "1", note: "" }
      : { name: d.name, floorId: String(d.floorId), hostId: String(d.hostId), slaveId: String(d.slaveId), note: d.note });
  };
  const H = (k: string) => ({
    value: hf[k] ?? "",
    onChange: (e: { target: { value: string } }) => setHf({ ...hf, [k]: e.target.value }),
  });
  const D = (k: string) => ({
    value: df[k] ?? "",
    onChange: (e: { target: { value: string } }) => setDf({ ...df, [k]: e.target.value }),
  });

  return (
    <div>
      <div className="mb-4 flex items-center">
        <h2 className="text-xl font-bold">设备 / 主机</h2>
        <div className="ml-auto flex gap-2">
          <Btn kind="primary" onClick={() => openHost("new")}>新建主机</Btn>
          <Btn onClick={() => openDev("new")}>新建设备</Btn>
        </div>
      </div>
      <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm leading-6 text-[var(--dim)]">
        接入方式待确认：4G 主机通常在运营商 NAT 后，云平台未必能直连主机 IP:502。
        请按现场情况选择连接方式——直连公网IP/DDNS、VPN 专网，或主机主动建长连接由云端下发读取请求；
        长连接通道需主机协议确认后启用，平台不会假装已连接。
      </div>

      <h3 className="mb-2 font-bold">主机</h3>
      <div className="mb-6 space-y-2">
        {data.hosts.map((h) => (
          <Card key={h.id} className="!py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{h.name}</span>
              {h.example && <Badge>示例</Badge>}
              <Badge color={h.status === "online" ? "var(--green)" : h.status === "offline" ? "var(--red)" : undefined}>
                {h.status === "online" ? "在线" : h.status === "offline" ? "离线" : "待接入"}
              </Badge>
              {!h.enabled && <Badge>已停用</Badge>}
              <div className="ml-auto flex gap-2">
                <Btn disabled={poll.isPending} onClick={() => poll.mutate(h.id)}>立即轮询</Btn>
                <Btn onClick={() => openHost(h)}>编辑</Btn>
                <Btn kind="danger" confirmText="确认删除？" onClick={() => delHost.mutate(h.id)}>删除</Btn>
              </div>
            </div>
            <div className="mt-1 text-sm text-[var(--dim)]">
              {h.network} · {CONN[h.connectionMode]} · {h.ip ? `${h.ip}:${h.port}` : "未配置地址"}
              · 轮询 {h.pollIntervalSec}s · 超时 {h.timeoutMs}ms · 重试 {h.retryCount}
              · 连续失败 {h.failCount} · 最后成功 {fmtTime(h.lastOkAt)}
              {h.note && ` · ${h.note}`}
            </div>
            {h.lastError && <div className="mt-1 text-sm text-[var(--red)]">{h.lastError}</div>}
          </Card>
        ))}
        {data.hosts.length === 0 && <p className="text-sm text-[var(--dim)]">暂无主机。</p>}
      </div>

      <h3 className="mb-2 font-bold">设备（温湿度采集器）</h3>
      <div className="space-y-2">
        {data.devices.map((d) => (
          <Card key={d.id} className="flex flex-wrap items-center gap-2 !py-3">
            <span className="font-semibold">{d.name}</span>
            {d.example && <Badge>示例</Badge>}
            <span className="text-sm text-[var(--dim)]">
              {data.floors.find((f) => f.id === d.floorId)?.name} ·
              {" "}{data.hosts.find((h) => h.id === d.hostId)?.name} · 从站地址 {d.slaveId}
              · 测点 {data.points.filter((p) => p.deviceId === d.id).length} 个
            </span>
            <div className="ml-auto flex gap-2">
              <Btn onClick={() => openDev(d)}>编辑</Btn>
              <Btn kind="danger" confirmText="确认删除？" onClick={() => delDev.mutate(d.id)}>删除</Btn>
            </div>
          </Card>
        ))}
        {data.devices.length === 0 && <p className="text-sm text-[var(--dim)]">暂无设备。</p>}
      </div>

      {hostEdit && (
        <Modal title={hostEdit === "new" ? "新建主机" : "编辑主机"} onClose={() => setHostEdit(null)}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="主机名称 *"><input aria-label="主机名称" {...H("name")} /></Field>
            <Field label="联网方式"><input aria-label="联网方式" {...H("network")} placeholder="4G" /></Field>
            <Field label="连接方式">
              <select aria-label="连接方式" {...H("connectionMode")}>
                <option value="direct">直连公网IP/DDNS</option>
                <option value="vpn">VPN专网</option>
                <option value="longlink">主机主动长连接（待协议确认）</option>
              </select>
            </Field>
            <Field label="IP / 域名"><input aria-label="IP或域名" {...H("ip")} placeholder="待接入可留空" /></Field>
            <Field label="端口"><input aria-label="端口" type="number" {...H("port")} /></Field>
            <Field label="轮询周期（秒）"><input aria-label="轮询周期秒" type="number" {...H("pollIntervalSec")} /></Field>
            <Field label="超时（毫秒）"><input aria-label="超时毫秒" type="number" {...H("timeoutMs")} /></Field>
            <Field label="失败重试次数（0-3）"><input aria-label="重试次数" type="number" {...H("retryCount")} /></Field>
            <Field label="启用">
              <select aria-label="启用" {...H("enabled")}><option value="1">启用</option><option value="0">停用</option></select>
            </Field>
            <Field label="备注"><input aria-label="主机备注" {...H("note")} /></Field>
          </div>
          <div className="mt-4"><Btn kind="primary" disabled={saveHost.isPending || !(hf.name ?? "").trim()} onClick={() => saveHost.mutate()}>保存主机</Btn></div>
        </Modal>
      )}
      {devEdit && (
        <Modal title={devEdit === "new" ? "新建设备" : "编辑设备"} onClose={() => setDevEdit(null)}>
          <div className="space-y-3">
            <Field label="设备名称 *"><input aria-label="设备名称" {...D("name")} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="所属楼层">
                <select aria-label="所属楼层" {...D("floorId")}>
                  {data.floors.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </Field>
              <Field label="所属主机">
                <select aria-label="所属主机" {...D("hostId")}>
                  {data.hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </Field>
              <Field label="Modbus 从站地址"><input aria-label="从站地址" type="number" {...D("slaveId")} /></Field>
              <Field label="备注"><input aria-label="设备备注" {...D("note")} /></Field>
            </div>
            {(data.floors.length === 0 || data.hosts.length === 0) &&
              <p className="text-sm text-[var(--amber)]">请先建好楼层和主机再添加设备。</p>}
            <Btn kind="primary" disabled={saveDev.isPending || !(df.name ?? "").trim() || !df.floorId || !df.hostId}
              onClick={() => saveDev.mutate()}>保存设备</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- 测点配置 ----------
const BYTE_ORDERS: Record<string, string[]> = {
  int16: ["AB", "BA"], uint16: ["AB", "BA"],
  int32: ["ABCD", "CDAB", "BADC", "DCBA"],
  uint32: ["ABCD", "CDAB", "BADC", "DCBA"],
  float32: ["ABCD", "CDAB", "BADC", "DCBA"],
};

function Points({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [editing, setEditing] = useState<Point | null | "new">(null);
  const [f, setF] = useState<Record<string, string>>({});
  const [testResult, setTestResult] = useState("");
  const save = useMutation({
    mutationFn: () => api.savePoint({
      id: editing && editing !== "new" ? editing.id : undefined,
      deviceId: Number(f.deviceId), name: f.name ?? "",
      kind: (f.kind ?? "temperature") as "temperature" | "humidity",
      registerAddress: Number(f.registerAddress) || 0,
      byteOffset: Number(f.byteOffset) || 0,
      functionCode: Number(f.functionCode) || 3,
      byteOrder: f.byteOrder ?? "AB",
      dataType: (f.dataType ?? "int16") as "int16" | "uint16" | "int32" | "uint32" | "float32",
      scale: Number(f.scale), offsetValue: Number(f.offsetValue) || 0,
      decimals: Number(f.decimals) || 0,
      alarmLow: numOrNull(f.alarmLow ?? ""), alarmHigh: numOrNull(f.alarmHigh ?? ""),
      warnLow: numOrNull(f.warnLow ?? ""), warnHigh: numOrNull(f.warnHigh ?? ""),
      severeLow: numOrNull(f.severeLow ?? ""), severeHigh: numOrNull(f.severeHigh ?? ""),
      validMin: numOrNull(f.validMin ?? ""), validMax: numOrNull(f.validMax ?? ""),
      hysteresis: Number(f.hysteresis) || 0,
      alarmLevel: (f.alarmLevel ?? "general") as "warn" | "general" | "severe",
      confirmCount: Number(f.confirmCount) || 1,
      enabled: f.enabled !== "0",
    }),
    ...useSave(setNotice, () => setEditing(null)),
  });
  const del = useMutation({ mutationFn: (id: number) => api.deletePoint({ id }), ...useSave(setNotice) });
  const test = useMutation({
    mutationFn: () => api.testParse({
      registers: (f.testRegs ?? "").split(/[\s,，]+/).filter(Boolean)
        .map((x) => parseInt(x, x.toLowerCase().startsWith("0x") ? 16 : 10)),
      dataType: (f.dataType ?? "int16") as "int16" | "uint16" | "int32" | "uint32" | "float32",
      byteOrder: f.byteOrder ?? "AB",
      scale: Number(f.scale), offsetValue: Number(f.offsetValue) || 0,
      decimals: Number(f.decimals) || 0, byteOffset: Number(f.byteOffset) || 0,
      validMin: numOrNull(f.validMin ?? ""), validMax: numOrNull(f.validMax ?? ""),
    }),
    onSuccess: (r) => setTestResult(r.message),
    onError: (e) => setTestResult(e instanceof Error ? e.message : "测试失败"),
  });

  const open = (p: Point | "new") => {
    setEditing(p);
    setTestResult("");
    setF(p === "new"
      ? { name: "", deviceId: String(data.devices[0]?.id ?? ""), kind: "temperature",
          registerAddress: "0", byteOffset: "0", functionCode: "3", byteOrder: "AB",
          dataType: "int16", scale: "0.1", offsetValue: "0", decimals: "1",
          alarmLow: "", alarmHigh: "", warnLow: "", warnHigh: "", severeLow: "",
          severeHigh: "", validMin: "-40", validMax: "80", hysteresis: "0.5",
          alarmLevel: "general", confirmCount: "1", enabled: "1", testRegs: "0x0101" }
      : { name: p.name, deviceId: String(p.deviceId), kind: p.kind,
          registerAddress: String(p.registerAddress), byteOffset: String(p.byteOffset),
          functionCode: String(p.functionCode), byteOrder: p.byteOrder,
          dataType: p.dataType, scale: String(p.scale), offsetValue: String(p.offsetValue),
          decimals: String(p.decimals),
          alarmLow: p.alarmLow?.toString() ?? "", alarmHigh: p.alarmHigh?.toString() ?? "",
          warnLow: p.warnLow?.toString() ?? "", warnHigh: p.warnHigh?.toString() ?? "",
          severeLow: p.severeLow?.toString() ?? "", severeHigh: p.severeHigh?.toString() ?? "",
          validMin: p.validMin?.toString() ?? "", validMax: p.validMax?.toString() ?? "",
          hysteresis: String(p.hysteresis), alarmLevel: p.alarmLevel,
          confirmCount: String(p.confirmCount), enabled: p.enabled ? "1" : "0",
          testRegs: p.lastRaw || "0x0101" });
  };
  const F = (k: string) => ({
    value: f[k] ?? "",
    onChange: (e: { target: { value: string } }) => {
      const next = { ...f, [k]: e.target.value };
      if (k === "dataType") {
        const orders = BYTE_ORDERS[e.target.value] ?? ["AB"];
        if (!orders.includes(next.byteOrder ?? "")) next.byteOrder = orders[0]!;
      }
      setF(next);
    },
  });

  return (
    <div>
      <div className="mb-4 flex items-center">
        <h2 className="text-xl font-bold">测点配置</h2>
        <span className="ml-3 hidden text-sm text-[var(--dim)] sm:inline">
          解析公式：原始值 × 倍率 + 数值偏移（报文位置偏移与数值偏移分开配置）
        </span>
        <div className="ml-auto">
          <Btn kind="primary" onClick={() => open("new")}>新建测点</Btn>
        </div>
      </div>
      <div className="space-y-2">
        {data.points.map((p) => (
          <Card key={p.id} className="!py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{p.name}</span>
              {p.example && <Badge>示例</Badge>}
              <Badge color={p.kind === "temperature" ? "#ffb59a" : "#8fe6f2"}>{kindLabel(p.kind)}</Badge>
              {!p.enabled && <Badge>已停用</Badge>}
              <span className="mono text-lg font-bold text-[var(--accent)]">
                {p.lastValue === null ? "—" : `${p.lastValue.toFixed(p.decimals)}${unit(p.kind)}`}
              </span>
              {p.lastSource === "sim" && <Badge color="var(--amber)">模拟</Badge>}
              {p.lastQuality === "bad" && <Badge color="var(--amber)">数据异常</Badge>}
              <div className="ml-auto flex gap-2">
                <Btn onClick={() => open(p)}>编辑</Btn>
                <Btn kind="danger" confirmText="确认删除测点及历史？" onClick={() => del.mutate(p.id)}>删除</Btn>
              </div>
            </div>
            <div className="mono mt-1 text-xs leading-5 text-[var(--dim)]">
              {p.floorName} / {p.deviceName} / {p.hostName} · FC{p.functionCode}
              {" "}寄存器 {p.registerAddress}（占用 {p.registerCount} 个，字节偏移 {p.byteOffset}）
              · {p.dataType} · 字节序 {p.byteOrder} · 倍率 {p.scale} · 数值偏移 {p.offsetValue}
              · 配置v{p.configVersion}
              <br />
              报警：预警 {p.warnLow ?? "—"}~{p.warnHigh ?? "—"} / 一般 {p.alarmLow ?? "—"}~{p.alarmHigh ?? "—"}
              {" "}/ 严重 {p.severeLow ?? "—"}~{p.severeHigh ?? "—"} {unit(p.kind)}
              · 回差 {p.hysteresis} · 连续确认 {p.confirmCount} 次
              · 原始 {p.lastRaw || "—"} · {fmtTime(p.lastReadAt)}
            </div>
          </Card>
        ))}
        {data.points.length === 0 && (
          <Empty title="暂无测点" hint="先建楼层、主机、设备，再新建测点并配置寄存器地址、字节序、倍率与报警阈值。" />
        )}
      </div>

      {editing && (
        <Modal title={editing === "new" ? "新建测点" : "编辑测点"} onClose={() => setEditing(null)}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="测点名称 *"><input aria-label="测点名称" {...F("name")} /></Field>
            <Field label="所属设备">
              <select aria-label="所属设备" {...F("deviceId")}>
                {data.devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {data.floors.find((x) => x.id === d.floorId)?.name} / {d.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="类型">
              <select aria-label="测点类型" {...F("kind")}>
                <option value="temperature">温度</option>
                <option value="humidity">湿度</option>
              </select>
            </Field>
            <Field label="功能码">
              <select aria-label="功能码" {...F("functionCode")}>
                <option value="3">03 保持寄存器</option>
                <option value="4">04 输入寄存器</option>
              </select>
            </Field>
            <Field label="寄存器地址（报文位置）"><input aria-label="寄存器地址" type="number" {...F("registerAddress")} /></Field>
            <Field label="字节偏移（报文内，0/1）"><input aria-label="字节偏移" type="number" {...F("byteOffset")} /></Field>
            <Field label="数据类型">
              <select aria-label="数据类型" {...F("dataType")}>
                {Object.keys(BYTE_ORDERS).map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="字节序/字序（大小端）">
              <select aria-label="字节序" {...F("byteOrder")}>
                {(BYTE_ORDERS[f.dataType ?? "int16"] ?? ["AB"]).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </Field>
            <Field label="倍率"><input aria-label="倍率" type="number" step="any" {...F("scale")} /></Field>
            <Field label="数值偏移量"><input aria-label="数值偏移量" type="number" step="any" {...F("offsetValue")} /></Field>
            <Field label="小数位"><input aria-label="小数位" type="number" {...F("decimals")} /></Field>
            <Field label="启用">
              <select aria-label="测点启用" {...F("enabled")}><option value="1">启用</option><option value="0">停用</option></select>
            </Field>
          </div>
          <div className="mt-4 text-sm font-semibold">分级报警阈值（温度与湿度都报警，留空为不设该级）</div>
          <div className="mt-2 grid grid-cols-2 gap-3">
            <Field label="预警上限"><input aria-label="预警上限" type="number" step="any" {...F("warnHigh")} /></Field>
            <Field label="预警下限"><input aria-label="预警下限" type="number" step="any" {...F("warnLow")} /></Field>
            <Field label="一般上限"><input aria-label="一般上限" type="number" step="any" {...F("alarmHigh")} /></Field>
            <Field label="一般下限"><input aria-label="一般下限" type="number" step="any" {...F("alarmLow")} /></Field>
            <Field label="严重上限"><input aria-label="严重上限" type="number" step="any" {...F("severeHigh")} /></Field>
            <Field label="严重下限"><input aria-label="严重下限" type="number" step="any" {...F("severeLow")} /></Field>
            <Field label="恢复回差"><input aria-label="恢复回差" type="number" step="any" {...F("hysteresis")} /></Field>
            <Field label="连续确认次数（防抖）"><input aria-label="连续确认次数" type="number" {...F("confirmCount")} /></Field>
            <Field label="合理量程下限（超限判数据异常）"><input aria-label="合理量程下限" type="number" step="any" {...F("validMin")} /></Field>
            <Field label="合理量程上限"><input aria-label="合理量程上限" type="number" step="any" {...F("validMax")} /></Field>
          </div>
          <div className="mt-4 rounded-xl bg-[var(--surface2)] p-3">
            <div className="text-sm font-semibold">测试解析（不入库）</div>
            <div className="mt-2 flex gap-2">
              <input aria-label="测试寄存器值" {...F("testRegs")} placeholder="如 0x0101 或 257；32位填两个" />
              <Btn disabled={test.isPending} onClick={() => test.mutate()}>测试解析</Btn>
            </div>
            {testResult && <p className="mono mt-2 text-sm text-[var(--accent)]">{testResult}</p>}
          </div>
          <div className="mt-4">
            <Btn kind="primary" disabled={save.isPending || !(f.name ?? "").trim() || !f.deviceId}
              onClick={() => save.mutate()}>保存测点</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- Modbus 配置 / 模拟 / 手动写入 ----------
function Modbus({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [hostId, setHostId] = useState("");
  const [startAddress, setStartAddress] = useState("0");
  const [registers, setRegisters] = useState("");
  const poll = useMutation({ mutationFn: (id: number) => api.pollHost({ hostId: id }), ...useSave(setNotice) });
  const pollAll = useMutation({ mutationFn: () => api.pollAllDue({}), ...useSave(setNotice) });
  const ingest = useMutation({
    mutationFn: () => api.ingestRegisters({
      hostId: Number(hostId || data.hosts[0]?.id),
      startAddress: Number(startAddress) || 0,
      registers: registers.split(/[\s,，]+/).filter(Boolean)
        .map((x) => parseInt(x, x.toLowerCase().startsWith("0x") ? 16 : 10)),
      slaveId: null,
    }),
    ...useSave(setNotice),
  });
  const seed = useMutation({ mutationFn: () => api.seedExample({}), ...useSave(setNotice) });
  const sim = useMutation({
    mutationFn: (enabled: boolean) => api.setSimMode({ enabled }), ...useSave(setNotice),
  });
  const simOffline = useMutation({
    mutationFn: (enabled: boolean) => api.setSimOffline({ enabled }), ...useSave(setNotice),
  });
  const simTick = useMutation({ mutationFn: () => api.simTick({}), ...useSave(setNotice) });
  const clearSim = useMutation({ mutationFn: () => api.clearSimData({}), ...useSave(setNotice) });
  const scenario = useMutation({
    mutationFn: (args: { scenario: "normal" | "overtemp" | "humidity" | "offline" | "mixed"; speed: number }) =>
      api.setSimScenario(args),
    ...useSave(setNotice),
  });
  const [simSpeed, setSimSpeed] = useState(1);

  return (
    <div>
      <h2 className="mb-4 text-xl font-bold">Modbus 配置</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h3 className="mb-2 font-bold">轮询策略</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm leading-6 text-[var(--dim)]">
            <li>设备不主动上传，云平台按各主机周期定时轮询（周期在主机配置中设置）。</li>
            <li>单主机串行、多主机有限并发（3 台），独立超时与有限重试。</li>
            <li>测点按从站/功能码分组，连续寄存器合并批量读取，整段失败自动分段降级。</li>
            <li>连续失败 5 次熔断降频（间隔×4），上一轮未完成不堆积。</li>
            <li>4G 主机接入方式（直连/VPN/长连接）在「设备/主机」中按现场确认，待确认前不假装已连接。</li>
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <Btn kind="primary" disabled={pollAll.isPending} onClick={() => pollAll.mutate()}>
              立即轮询到期主机
            </Btn>
            {data.hosts.map((h) => (
              <Btn key={h.id} disabled={poll.isPending} onClick={() => poll.mutate(h.id)}>
                轮询 {h.name}
              </Btn>
            ))}
          </div>
        </Card>

        <Card>
          <h3 className="mb-2 font-bold">模拟模式（演示）</h3>
          <p className="text-sm leading-6 text-[var(--dim)]">
            按测点配置反算原始寄存器并走完整解析/入库/分级报警/曲线/日志链路；
            所有模拟数据在页面与日志中明确标注「模拟」，关掉并清除后回到真实待接入状态。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Btn onClick={() => seed.mutate()} disabled={seed.isPending}>预置示例配置</Btn>
            {data.simMode ? (
              <>
                <Btn kind="primary" onClick={() => simTick.mutate()} disabled={simTick.isPending}>
                  立即模拟一轮
                </Btn>
                <Btn onClick={() => simOffline.mutate(!data.simOffline)}>
                  {data.simOffline ? "恢复模拟在线" : "模拟主机离线"}
                </Btn>
                <Btn kind="danger" onClick={() => sim.mutate(false)}>关闭模拟模式</Btn>
              </>
            ) : (
              <Btn kind="primary" onClick={() => sim.mutate(true)} disabled={sim.isPending}>
                开启模拟模式
              </Btn>
            )}
            <Btn kind="danger" confirmText="确认清除模拟数据？" onClick={() => clearSim.mutate()} disabled={clearSim.isPending}>
              清除模拟数据
            </Btn>
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">
            当前状态：{data.simMode ? "模拟模式开启（每20秒自动模拟一轮）" : "模拟模式关闭"}
            {data.simOffline ? " · 模拟离线中" : ""}
            {` · 场景 ${data.simScenario} · ${data.simSpeed}x`}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-sm text-[var(--dim)]">场景注入：</span>
            {([["normal", "正常"], ["overtemp", "超温"], ["humidity", "湿度超限"],
               ["offline", "离线"], ["mixed", "混合"]] as const).map(([k, label]) => (
              <Btn key={k} disabled={scenario.isPending}
                onClick={() => scenario.mutate({ scenario: k, speed: simSpeed })}>
                {label}
              </Btn>
            ))}
            <select aria-label="模拟倍速" className="!w-24" value={simSpeed}
              onChange={(e) => setSimSpeed(Number(e.target.value))}>
              {[1, 5, 20, 60].map((v) => <option key={v} value={v}>{v}x</option>)}
            </select>
          </div>
        </Card>

        <Card>
          <h3 className="mb-2 font-bold">手动写入原始寄存器（联调）</h3>
          <p className="mb-3 text-sm text-[var(--dim)]">
            把抓到的报文寄存器值填进来，按测点配置解析入库并判定报警；也可由外部采集程序调用
            ingestRegisters 接口写入。
          </p>
          <div className="space-y-3">
            <Field label="主机">
              <select aria-label="写入主机" value={hostId || String(data.hosts[0]?.id ?? "")}
                onChange={(e) => setHostId(e.target.value)}>
                {data.hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
              </select>
            </Field>
            <Field label="起始寄存器地址">
              <input {...FIELDS.ingestRegisters.startAddress} aria-label="起始寄存器地址" type="number" value={startAddress}
                onChange={(e) => setStartAddress(e.target.value)} />
            </Field>
            <Field label="寄存器值（空格分隔，支持 0x 十六进制）">
              <input aria-label="寄存器值" value={registers}
                onChange={(e) => setRegisters(e.target.value)}
                placeholder="如 0x0101 0x0226" />
            </Field>
            <Btn kind="primary" disabled={ingest.isPending || !registers.trim() || data.hosts.length === 0}
              onClick={() => ingest.mutate()}>解析并入库</Btn>
          </div>
        </Card>

        <Card>
          <h3 className="mb-2 font-bold">真实主机接入需要老板提供</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm leading-6 text-[var(--dim)]">
            <li>主机型号与 4G 联网方式：是否有公网 IP/DDNS、是否走 VPN、还是主机主动连云端长连接。</li>
            <li>Modbus TCP 地址与端口、从站地址分配。</li>
            <li>寄存器表：每层温湿度寄存器地址、数据类型、字节序、倍率。</li>
            <li>采集周期要求与历史数据保存时长。</li>
          </ul>
          <p className="mt-2 text-sm text-[var(--dim)]">
            提供后在「设备/主机」填地址、按寄存器表配测点，平台即可开始真实轮询；在此之前可用模拟模式看效果。
          </p>
        </Card>
      </div>
    </div>
  );
}

// ---------- 报警中心 ----------
function Alarms({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [status, setStatus] = useState<"all" | "active" | "acked" | "recovered">("all");
  const alarms = useQuery({
    queryKey: ["alarms", status],
    queryFn: () => api.listAlarms({ status, limit: 200 }),
    refetchInterval: 15000,
  });
  const ack = useMutation({ mutationFn: (id: number) => api.ackAlarm({ id }), ...useSave(setNotice) });
  const counts = {
    warn: data.activeAlarms.filter((a) => a.level === "warn").length,
    general: data.activeAlarms.filter((a) => a.level === "general").length,
    severe: data.activeAlarms.filter((a) => a.level === "severe").length,
  };
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">报警中心</h2>
        {data.simMode && <Badge color="var(--amber)">含模拟报警</Badge>}
        <div className="flex gap-2 text-sm">
          {(Object.keys(counts) as (keyof typeof counts)[]).map((k) => (
            <span key={k} style={{ color: LEVEL[k]?.color }}>
              {LEVEL[k]?.label} {counts[k]}
            </span>
          ))}
        </div>
        <div className="ml-auto flex gap-1.5">
          {([["all", "全部"], ["active", "未确认"], ["acked", "已确认"], ["recovered", "已恢复"]] as const)
            .map(([k, label]) => (
              <button key={k} onClick={() => setStatus(k)}
                className={`rounded-full px-3 py-1.5 text-sm ${
                  status === k ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                    : "bg-[var(--surface)] text-[var(--dim)]"}`}>
                {label}
              </button>
            ))}
        </div>
      </div>
      <div className="space-y-2">
        {(alarms.data?.alarms ?? []).map((a) => (
          <Card key={a.id} className="flex flex-wrap items-center gap-2 !py-3">
            <span className="font-bold" style={{ color: LEVEL[a.level]?.color }}>
              {LEVEL[a.level]?.label}
            </span>
            <span className="font-semibold">{a.floorName} {a.pointName}</span>
            <span className="mono text-sm">
              {a.value}{unit(a.kind)} {a.direction === "high" ? ">" : "<"} {a.threshold}{unit(a.kind)}
            </span>
            <Badge color={a.status === "recovered" ? "var(--green)" : a.status === "acked" ? "var(--blue)" : "var(--red)"}>
              {a.status === "recovered" ? "已恢复" : a.status === "acked" ? `已确认（${a.ackedBy}）` : "未确认"}
            </Badge>
            <span className="text-xs text-[var(--dim)]">
              触发 {fmtTime(a.triggeredAt)}
              {a.peakValue !== null && ` · 峰值 ${a.peakValue}${unit(a.kind)}`}
              {a.source === "sim" && " · 模拟"}
              {a.recoveredAt && ` · 恢复 ${fmtTime(a.recoveredAt)}`}
            </span>
            {a.status === "active" && (
              <div className="ml-auto">
                <Btn kind="primary" disabled={ack.isPending} onClick={() => ack.mutate(a.id)}>
                  确认报警
                </Btn>
              </div>
            )}
          </Card>
        ))}
        {alarms.data?.alarms.length === 0 && (
          <Empty title="暂无报警记录"
            hint="温度与湿度都会按分级阈值报警，只在页面弹窗并记录在这里。开启模拟模式可以演示报警全过程。" />
        )}
      </div>
    </div>
  );
}

// ---------- 历史曲线 ----------
const SERIES_COLORS = ["#2dd4bf", "#4da3ff", "#ffb224", "#ff8b96", "#a78bfa", "#7df0b2", "#f472b6", "#facc15"];

function History({ data }: { data: State }) {
  const [kind, setKind] = useState<"temperature" | "humidity">("temperature");
  const [rangeHours, setRangeHours] = useState(24);
  const candidates = data.points.filter((p) => p.kind === kind);
  const [selected, setSelected] = useState<number[]>([]);
  const effective = selected.filter((id) => candidates.some((p) => p.id === id));
  const chosen = effective.length > 0 ? effective : candidates.slice(0, 3).map((p) => p.id);

  const now = Date.now();
  const history = useQuery({
    queryKey: ["history", chosen.join(","), rangeHours],
    queryFn: () => api.history({
      pointIds: chosen, fromMs: now - rangeHours * 3600000, toMs: now, limit: 20000,
    }),
    enabled: chosen.length > 0,
    refetchInterval: 30000,
  });

  const chartData = useMemo(() => {
    const byTime = new Map<number, Record<string, number | null>>();
    for (const s of history.data?.series ?? []) {
      for (const pt of s.points) {
        const row = byTime.get(pt.t) ?? { t: pt.t };
        row[`p${s.pointId}`] = pt.v;
        byTime.set(pt.t, row);
      }
    }
    return [...byTime.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  }, [history.data]);

  const logExport = useMutation({
    mutationFn: (args: { format: string; detail: string }) => api.logExport(args),
    onError: () => {},
  });
  const exportCsv = () => {
    const series = history.data?.series ?? [];
    const lines = ["时间,楼层,测点,类型,数值,单位,来源标注"];
    for (const s of series) {
      for (const pt of s.points) {
        if (pt.v === null) continue;
        lines.push([
          new Date(pt.t).toLocaleString("zh-CN"), s.floorName, s.name,
          kindLabel(s.kind), pt.v, unit(s.kind),
          data.simMode ? "模拟数据" : "真实入库",
        ].join(","));
      }
    }
    const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `温度监管历史数据-${kindLabel(kind)}${data.simMode ? "_模拟数据" : ""}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    logExport.mutate({ format: "CSV", detail: `${kindLabel(kind)} 近${rangeHours}小时 ${series.length}个测点${data.simMode ? "（模拟数据）" : ""}` });
  };

  const exportExcel = () => {
    const series = history.data?.series ?? [];
    const esc = (v: string | number) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const sheets = series.map((s) => {
      const rows = s.points.filter((pt) => pt.v !== null).map((pt) =>
        `<Row><Cell><Data ss:Type="String">${esc(new Date(pt.t).toLocaleString("zh-CN"))}</Data></Cell>` +
        `<Cell><Data ss:Type="Number">${pt.v}</Data></Cell></Row>`).join("");
      return `<Worksheet ss:Name="${esc(`${s.floorName}${s.name}`.slice(0, 30))}"><Table>` +
        `<Row><Cell><Data ss:Type="String">时间</Data></Cell><Cell><Data ss:Type="String">${kindLabel(s.kind)}(${unit(s.kind)})${data.simMode ? " 模拟数据" : ""}</Data></Cell></Row>` +
        rows + `</Table></Worksheet>`;
    }).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${sheets}</Workbook>`;
    const blob = new Blob(["﻿" + xml], { type: "application/vnd.ms-excel" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `温度监管历史数据-${kindLabel(kind)}${data.simMode ? "_模拟数据" : ""}.xls`;
    a.click();
    URL.revokeObjectURL(url);
    logExport.mutate({ format: "Excel多sheet", detail: `${kindLabel(kind)} 近${rangeHours}小时 ${series.length}个测点${data.simMode ? "（模拟数据）" : ""}` });
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">历史曲线</h2>
        {data.simMode && <Badge color="var(--amber)">模拟数据</Badge>}
        <div className="flex gap-1.5">
          {(["temperature", "humidity"] as const).map((k) => (
            <button key={k} onClick={() => { setKind(k); setSelected([]); }}
              className={`rounded-full px-3 py-1.5 text-sm ${
                kind === k ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                  : "bg-[var(--surface)] text-[var(--dim)]"}`}>
              {kindLabel(k)}
            </button>
          ))}
        </div>
        <div className="flex gap-1.5">
          {[[1, "1小时"], [6, "6小时"], [24, "24小时"], [168, "7天"], [720, "30天"]].map(([h, label]) => (
            <button key={h} onClick={() => setRangeHours(h as number)}
              className={`rounded-full px-3 py-1.5 text-sm ${
                rangeHours === h ? "bg-[var(--surface2)] font-semibold text-[var(--accent)]"
                  : "bg-[var(--surface)] text-[var(--dim)]"}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto">
          <Btn onClick={exportCsv} disabled={!history.data}>导出CSV</Btn>
          <Btn onClick={exportExcel} disabled={!history.data}>导出Excel（多sheet）</Btn>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        {candidates.map((p, i) => {
          const on = chosen.includes(p.id);
          return (
            <button key={p.id} aria-pressed={on}
              onClick={() => setSelected(on
                ? chosen.filter((id) => id !== p.id)
                : chosen.length >= 5 ? chosen : [...chosen, p.id])}
              className="rounded-full border px-3 py-1.5 text-sm"
              style={{
                borderColor: on ? SERIES_COLORS[i % SERIES_COLORS.length] : "var(--border)",
                color: on ? SERIES_COLORS[i % SERIES_COLORS.length] : "var(--dim)",
              }}>
              {p.floorName} {p.name}
            </button>
          );
        })}
        {candidates.length > 0 && (
          <span className="self-center text-xs text-[var(--dim)]">多测点对比最多 5 条</span>
        )}
        {candidates.length === 0 && (
          <p className="text-sm text-[var(--dim)]">暂无{kindLabel(kind)}测点，先去测点配置添加。</p>
        )}
      </div>

      <Card>
        {chartData.length === 0 ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">
            该时间范围内暂无入库数据。开启模拟模式或接入真实主机轮询后，曲线会用真实入库数据绘制；
            数据异常与长时间断点会断开不连线。
          </p>
        ) : (
          <div className="h-[340px]">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#1f3a52" strokeDasharray="3 3" />
                <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]}
                  tick={{ fill: "#7e97ab", fontSize: 11 }}
                  tickFormatter={(t: number) => {
                    const d = new Date(t);
                    return rangeHours > 48
                      ? `${d.getMonth() + 1}/${d.getDate()}`
                      : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
                  }} />
                <YAxis tick={{ fill: "#7e97ab", fontSize: 11 }}
                  domain={["auto", "auto"]}
                  tickFormatter={(v: number) => `${v}${unit(kind)}`} width={64} />
                <Tooltip
                  contentStyle={{ background: "#122233", border: "1px solid #1f3a52", color: "#dcebf5" }}
                  labelFormatter={(t) => fmtTime(Number(t))}
                  formatter={(v, name) => [`${v}${unit(kind)}`, name]} />
                <Legend />
                {(history.data?.series ?? []).map((s, i) => (
                  <Line key={s.pointId} type="monotone" dataKey={`p${s.pointId}`}
                    name={`${s.floorName} ${s.name}`}
                    stroke={SERIES_COLORS[i % SERIES_COLORS.length]}
                    dot={false} strokeWidth={2} connectNulls={false} />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </Card>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {(history.data?.series ?? []).map((s, i) => (
          <Card key={s.pointId} className="!py-3">
            <div className="font-semibold" style={{ color: SERIES_COLORS[i % SERIES_COLORS.length] }}>
              {s.floorName} {s.name}
            </div>
            <div className="mono mt-1 text-sm text-[var(--dim)]">
              最大 {s.max ?? "—"}{unit(s.kind)} · 最小 {s.min ?? "—"}{unit(s.kind)}
              · 平均 {s.avg ?? "—"}{unit(s.kind)} · {s.count} 条
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}

// ---------- 日志 ----------
function Logs() {
  const [category, setCategory] = useState<"all" | "run" | "alarm" | "op">("all");
  const [pages, setPages] = useState(1);
  const logs = useQuery({
    queryKey: ["logs", category, pages],
    queryFn: () => api.listLogs({ category, limit: 50 * pages, offset: 0 }),
    refetchInterval: 20000,
  });
  const catLabel: Record<string, string> = { run: "运行", alarm: "报警", op: "操作" };
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">日志</h2>
        <div className="flex gap-1.5">
          {([["all", "全部"], ["run", "运行日志"], ["alarm", "报警日志"], ["op", "操作日志"]] as const)
            .map(([k, label]) => (
              <button key={k} onClick={() => { setCategory(k); setPages(1); }}
                className={`rounded-full px-3 py-1.5 text-sm ${
                  category === k ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                    : "bg-[var(--surface)] text-[var(--dim)]"}`}>
                {label}
              </button>
            ))}
        </div>
      </div>
      <div className="space-y-2">
        {(logs.data?.logs ?? []).map((l) => (
          <Card key={l.id} className="!py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge color={l.category === "alarm" ? "var(--red)"
                : l.category === "op" ? "var(--blue)" : "var(--accent)"}>
                {catLabel[l.category]}
              </Badge>
              <span style={{ color: l.level === "error" ? "var(--red)"
                : l.level === "warn" ? "var(--amber)" : undefined }}>
                {l.message}
              </span>
              <span className="ml-auto text-xs text-[var(--dim)]">{fmtTime(l.createdAt)}</span>
            </div>
            {l.detail && <div className="mono mt-1 text-xs text-[var(--dim)]">{l.detail}</div>}
          </Card>
        ))}
        {logs.data?.logs.length === 0 && (
          <Empty title="暂无日志" hint="轮询、报警、配置修改（记录前后值）都会写到这里。日志不可删除。" />
        )}
        {(logs.data?.logs.length ?? 0) >= 50 * pages && (
          <div className="pt-2 text-center">
            <Btn onClick={() => setPages(pages + 1)}>加载更多日志</Btn>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 系统设置 / 用户权限 ----------
function Settings({ data, setNotice }: { data: State; setNotice: (s: string) => void }) {
  const [stale, setStale] = useState(String(data.staleMinutes));
  const [userName, setUserName] = useState("");
  const [userRole, setUserRole] = useState<"admin" | "operator" | "readonly">("operator");
  const [userMuseId, setUserMuseId] = useState("");
  const saveSettings = useMutation({
    mutationFn: () => api.saveSettings({ staleMinutes: Number(stale) || 5 }),
    ...useSave(setNotice),
  });
  const switchUser = useMutation({
    mutationFn: (userId: number) => api.setCurrentUser({ userId }), ...useSave(setNotice),
  });
  const saveUser = useMutation({
    mutationFn: () => api.saveUser({ name: userName, role: userRole, museId: userMuseId, enabled: true }),
    ...useSave(setNotice, () => setUserName("")),
  });
  const delUser = useMutation({
    mutationFn: (id: number) => api.deleteUser({ id }), ...useSave(setNotice),
  });
  const sim = useMutation({
    mutationFn: (enabled: boolean) => api.setSimMode({ enabled }), ...useSave(setNotice),
  });
  const clearSim = useMutation({ mutationFn: () => api.clearSimData({}), ...useSave(setNotice) });

  return (
    <div>
      <h2 className="mb-4 text-xl font-bold">系统设置</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h3 className="mb-2 font-bold">用户与权限</h3>
          <p className="mb-3 text-sm leading-6 text-[var(--dim)]">
            管理员可改全部配置与用户；操作员可改配置、确认报警、轮询；只读只能查看。
            权限按真实登录身份在后端校验：协作者需把 Muse ID 填到对应用户，未映射的访客只读；
            所有者可切换身份演示各角色。修改记录进操作日志（含前后值）。
          </p>
          <div className="space-y-2">
            {data.users.map((u) => (
              <div key={u.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--surface2)] px-3 py-2">
                <span className="font-semibold">{u.name}</span>
                <Badge>{ROLE[u.role]}</Badge>
                {u.museId && <span className="mono text-xs text-[var(--dim)]">{u.museId}</span>}
                {u.id === data.currentUserId && <Badge color="var(--accent)">当前身份</Badge>}
                <div className="ml-auto flex gap-2">
                  {u.id !== data.currentUserId && (
                    <Btn onClick={() => switchUser.mutate(u.id)}>切换为此身份</Btn>
                  )}
                  <Btn kind="danger" confirmText="确认删除用户？" onClick={() => delUser.mutate(u.id)}>删除</Btn>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <input {...FIELDS.saveUser.name} aria-label="新用户姓名" className="!w-40" value={userName}
              onChange={(e) => setUserName(e.target.value)} placeholder="新用户姓名" />
            <select aria-label="新用户角色" className="!w-32" value={userRole}
              onChange={(e) => setUserRole(e.target.value as typeof userRole)}>
              <option value="admin">管理员</option>
              <option value="operator">操作员</option>
              <option value="readonly">只读</option>
            </select>
            <input {...FIELDS.saveUser.museId} aria-label="协作者Muse ID" className="!w-48" value={userMuseId}
              onChange={(e) => setUserMuseId(e.target.value)} placeholder="协作者 Muse ID（可选）" />
            <Btn kind="primary" disabled={!userName.trim() || saveUser.isPending}
              onClick={() => saveUser.mutate()}>添加用户</Btn>
          </div>
        </Card>

        <div className="space-y-4">
          <Card>
            <h3 className="mb-2 font-bold">数据过期判定</h3>
            <p className="mb-3 text-sm text-[var(--dim)]">
              超过该分钟数没有新读数，实时监控会把数值标为「数据过期」，不拿旧值冒充实时。
              主机离线判定与轮询周期关联（超过 3 个周期无成功读取判离线）。
            </p>
            <div className="flex gap-2">
              <input {...FIELDS.saveSettings.staleMinutes} aria-label="数据过期分钟数" type="number" className="!w-32" value={stale}
                onChange={(e) => setStale(e.target.value)} />
              <Btn kind="primary" onClick={() => saveSettings.mutate()}>保存（分钟）</Btn>
            </div>
          </Card>
          <Card>
            <h3 className="mb-2 font-bold">模拟模式</h3>
            <p className="mb-3 text-sm text-[var(--dim)]">
              当前{data.simMode ? "开启中，数据为模拟" : "关闭，真实待接入状态"}。
            </p>
            <div className="flex flex-wrap gap-2">
              <Btn kind="primary" onClick={() => sim.mutate(!data.simMode)}>
                {data.simMode ? "关闭模拟模式" : "开启模拟模式"}
              </Btn>
              <Btn kind="danger" confirmText="确认清除模拟数据？" onClick={() => clearSim.mutate()}>清除模拟数据</Btn>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
