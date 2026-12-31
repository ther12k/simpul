import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { subscribeSse, passkeyRegistrationOptions, passkeyRegistrationResponse, passkeyAuthenticationOptions, passkeyAuthenticationResponse } from "lugas/client";
import { createSimpulTree } from "./api";
import { Bot as BotIcon, ClipboardList, FileText, ListChecks, LogOut, MessageCircle, PanelRight, Search, Send, Share2, Users, X } from "lucide-react";
import { AgentControls } from "./agent";
import { ApprovalQueue, type Approval } from "./approvals";
import { ConversationSidebar } from "./sidebar";
import { SpacesPanel, type SpaceDraft, type SpaceRef, type SpaceSummary } from "./spaces";
import type { SidebarState } from "../sidebar";
import type { ChannelKind } from "../channels";

type User = { id: string; name: string; role: string };
type Channel = { id: string; kind: ChannelKind; name: string | null; topic: string | null; unread: number; myRole: string; unreadThreads: Record<number, number> };
type Task = { id: string; channelId: string | null; title: string; assigneeId: string | null; status: string; dueAt: number | null; checklist: { id: string; title: string; done: boolean }[] };
type TaskPage = { tasks: Task[]; nextCursor: string | null; total: number; myOpen: number };
type Doc = { id: string; channelId: string; name: string; kind: string; mime: string; size: number; sha256: string; url?: string };
type Message = { id: number; channelId: string; authorId: string; authorName: string; parentId: number | null; body: string; mentions: string[]; createdAt: number };

async function post(path: string, body: unknown, signal?: AbortSignal) {
  const res = await fetch(path, {
    method: "POST", credentials: "include", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) throw new Error(data.title ?? `HTTP ${res.status}`);
  return data;
}
const getJson = async (path: string, signal?: AbortSignal) => {
  const res = await fetch(path, { credentials: "include", signal });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) throw new Error(data.title ?? `HTTP ${res.status}`);
  return data;
};

const DEMO = new URLSearchParams(location.search).has("demo");
const initialSidebar: SidebarState = { sections: [{ kind: "channel", collapsed: false },
  { kind: "workgroup", collapsed: false }, { kind: "dm", collapsed: false }], groups: [], placements: [] };
const sharedSpacePattern = /^\/\?channel=([\w:-]+)&space=([\w-]+)&version=(\d+)$/;
const parseSpaceLink = (line: string): SpaceRef | null => {
  const match = sharedSpacePattern.exec(line);
  const version = Number(match?.[3]);
  return match && Number.isSafeInteger(version) && version > 0 ? { channelId: match[1]!, id: match[2]!, version } : null;
};
const demoChannels: Channel[] = [
  { id: "c1", kind: "channel", name: "umum", topic: "Pengumuman tim", unread: 2, myRole: "owner", unreadThreads: {} },
  { id: "c2", kind: "channel", name: "gerbang-ocr", topic: "Seal + best-frame", unread: 0, myRole: "member", unreadThreads: {} },
  { id: "w1", kind: "workgroup", name: "WG Solution", topic: "Standup harian", unread: 5, myRole: "member", unreadThreads: {} },
  { id: "d1", kind: "dm", name: "Budi", topic: null, unread: 1, myRole: "member", unreadThreads: {} },
];
const demoMessages: Message[] = [
  { id: 1, channelId: "c1", authorId: "u2", authorName: "Budi", parentId: null, body: "Pagi semua, gate out 8083 sudah live semalam.", mentions: [], createdAt: Date.now() - 36e5 },
  { id: 2, channelId: "c1", authorId: "u1", authorName: "Rizky", parentId: null, body: "@Budi tolong cek dokumen seal terakhir, saya present ke depan.", mentions: ["u2"], createdAt: Date.now() - 18e5 },
  { id: 3, channelId: "c1", authorId: "u3", authorName: "Citra", parentId: 2, body: "Siap, thread ini ya biar rapi.", mentions: [], createdAt: Date.now() - 9e5 },
];

const css = `
:root{--bg:#0a0a0a;--panel:#141414;--panel2:#1c1c1c;--line:#2a2a2a;--text:#f2f2f2;--muted:#9a9a9a;--accent:#d4d4d4;--on-accent:#111;--bubble:#1f1f1f;--mine:#333}
[data-theme=light]{--bg:#f4f4f2;--panel:#fff;--panel2:#ececea;--line:#ddd;--text:#1a1a1a;--muted:#6b7280;--accent:#475569;--on-accent:#fff;--bubble:#fff;--mine:#e2e8f0}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;background:var(--bg);color:var(--text)}
button{cursor:pointer;border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:8px;padding:7px 12px}
button.primary{background:var(--accent);color:var(--on-accent);border-color:transparent;font-weight:600}
input,select,textarea{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:9px 11px;font:inherit}
.layout{display:grid;grid-template-columns:62px 226px minmax(0,1fr);grid-template-rows:60px minmax(0,1fr);height:100dvh}
.layout.with-thread{grid-template-columns:62px 226px minmax(0,1fr) 310px}
.side{background:var(--panel);border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0}
.side h1{font-size:17px;margin:0}.brand{display:flex;gap:8px;align-items:center;padding:16px;border-bottom:1px solid var(--line)}
.list{overflow:auto;padding:10px;flex:1}.group{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.08em;margin:14px 8px 6px}
.chan{display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;border:0;background:transparent;padding:9px 10px;border-radius:8px;color:var(--text)}
.chan:hover{background:var(--panel2)}.chan.active{background:var(--panel2);font-weight:600}
.badge{background:var(--accent);color:var(--on-accent);border-radius:999px;min-width:20px;text-align:center;font-size:11px;padding:1px 6px;font-weight:700}
.main{display:flex;flex-direction:column;min-width:0;min-height:0;grid-area:2/3}
.head{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:10px}
.head h2{margin:0;font-size:17px}.topic{color:var(--muted);font-size:13px}
.msgs{flex:1;overflow:auto;padding:18px;display:flex;flex-direction:column;gap:14px}
.msg{max-width:720px;display:grid;grid-template-columns:34px minmax(0,1fr);gap:10px}.msg .who{font-weight:600;font-size:13px}.msg .when{color:var(--muted);font-size:11px;margin-left:8px}
.msg .body{color:var(--text);margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
.msg .acts{margin-top:4px}.msg .acts button{padding:2px 8px;font-size:12px}
.composer{display:flex;align-items:center;gap:8px;padding:8px;margin:0 16px 14px;background:var(--panel2);border:1px solid var(--line);border-radius:8px}.composer textarea{flex:1;resize:vertical;height:46px;min-height:46px;max-height:32vh;background:transparent;border:0}
.stage{border-left:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column;min-height:0}.stage .view{flex:1;overflow:auto;padding:14px}.stage iframe{width:100%;height:100%;min-height:60vh;border:0;background:#fff}.stage img{max-width:100%}.stage pre{white-space:pre-wrap;word-break:break-word;font-size:13px}.stage table{border-collapse:collapse;font-size:13px}.stage td,.stage th{border:1px solid var(--line);padding:5px 8px}.banner{display:flex;justify-content:space-between;gap:10px;align-items:center}
.thread{border-left:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column;min-height:0}
.card{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:12px;margin:10px 18px}
.card h3{margin:0 0 6px;font-size:14px}.card .meta{color:var(--muted);font-size:12px;word-break:break-all}
.task{display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line);font-size:13px}
.bottomnav{display:none}.toast{position:fixed;top:14px;right:14px;background:var(--accent);color:var(--on-accent);padding:10px 14px;border-radius:10px;font-weight:600;z-index:9}
.auth{max-width:360px;margin:12vh auto;padding:28px;background:var(--panel);border:1px solid var(--line);border-radius:16px;display:grid;gap:10px}
@media(max-width:760px){
 .layout,.layout.with-thread{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);padding-bottom:58px}
 .side{display:none}.side.mobile-open{display:flex;position:fixed;inset:0 0 58px 0;z-index:5}
 .thread,.stage{position:fixed;inset:0 0 58px 0;z-index:6}
 .bottomnav{display:flex;position:fixed;left:0;right:0;bottom:0;height:58px;background:var(--panel);border-top:1px solid var(--line);z-index:7}
 .bottomnav button{flex:1;border:0;background:transparent;border-radius:0;font-size:13px}
 .bottomnav button.active{font-weight:700;text-decoration:underline}
}

.seg{display:flex;background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:2px;gap:2px}
.seg button{border:0;background:transparent;padding:4px 10px;border-radius:999px;font-size:12px;color:var(--muted)}
.seg button.active{background:var(--accent);color:var(--on-accent);font-weight:700}
body{font-size:15px;line-height:1.45;-webkit-font-smoothing:antialiased}
.brand h1,.head h2,.group{letter-spacing:0}
.chan{padding:10px 12px;border-radius:10px}.chan.active{box-shadow:inset 2px 0 0 var(--accent)}
.card{border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.18)}
.card[role=alert]{border-color:var(--accent)}
.composer textarea{border-radius:12px;padding:11px 13px}
button{border-radius:10px}button:hover{background:var(--line)}
button.primary:hover{opacity:.88;background:var(--accent)}
.stage .view{background:var(--bg)}
.task{padding:8px 2px}.badge{font-variant-numeric:tabular-nums}
@media(max-width:760px){.msgs{padding:12px}.card{margin:8px 12px}.head{padding:12px 14px}.composer{padding:10px}}
.main,.side,.thread,.stage,.fields,.fields label,.fields input,.composer textarea{min-width:0}
.head h2,.chan span,.task,.meta,.fields,.results{overflow-wrap:anywhere}
.head{flex-wrap:wrap}.card,.composer textarea,button,.msg .body{border-radius:8px}
.card{box-shadow:none}.settings-band{padding:14px 18px;border-bottom:1px solid var(--line)}
.settings-band h3{margin:0 0 8px;font-size:15px}.settings-band p{margin:0 0 10px}
.settings-band label,.fields label{display:block}.settings-band input[type=checkbox]{margin-right:6px}
.fields{display:grid;gap:8px;margin-top:10px;max-width:480px}.fields label :is(input:not([type=checkbox]),select){display:block;width:100%}
.fields fieldset{margin:0;min-width:0;border:1px solid var(--line);border-radius:8px}
.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.panel{overflow:auto;flex:1;overscroll-behavior:contain}.icon{display:inline-grid;place-items:center;width:34px;height:34px;padding:0}
.notice{margin:0;padding:8px 16px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.archive{align-self:center}
.task{justify-content:space-between;flex-wrap:wrap}.side,.stage,.thread{overscroll-behavior:contain}
button:disabled{opacity:.5;cursor:default}.toast{max-width:calc(100vw - 28px)}
.rail{grid-area:1/1/3/2;background:var(--bg);border-right:1px solid var(--line);display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 0;overflow:auto}
.rail-button{position:relative;width:40px;height:40px;flex:none;display:grid;place-items:center;padding:0;background:transparent;border-color:transparent;color:var(--muted)}
.rail-button[aria-pressed=true],.rail-button:hover{background:var(--panel2);color:var(--text)}
.rail-button.rail-home{background:var(--accent);color:var(--on-accent);margin-bottom:8px}
.rail-count{position:absolute;top:1px;right:1px;font-size:10px;padding:0 4px;border-radius:8px;background:var(--attention);color:var(--on-attention)}
.side{grid-area:1/2/3/3}
.workspace-bar{grid-area:1/3/2/-1;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 18px;background:var(--panel);border-bottom:1px solid var(--line);color:var(--muted);font-size:13px;min-width:0}
.workspace-bar>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.workspace-bar strong{color:var(--text)}.workspace-bar span span{padding:0 5px}
.eyebrow{color:var(--muted);font-weight:700;font-size:11px;text-transform:uppercase}
.brand .eyebrow{border:1px solid var(--line);border-radius:6px;padding:2px 6px}
.chan{gap:6px;padding:7px 8px}.channel-label{display:flex;align-items:center;gap:7px;min-width:0}.channel-label svg,.icon{flex:none}
.channel-label,.sidebar-tools,.space-viewer,.space-editor{overflow-wrap:anywhere}
.sidebar-section{margin-top:10px}.sidebar-row{display:grid;grid-template-columns:minmax(0,1fr) 28px;align-items:center;gap:2px}
.sidebar-heading{color:var(--muted);font-size:12px;font-weight:700}.sidebar-category{margin-left:7px;border-left:1px solid var(--line)}
.sidebar-category-name{font-size:12px;color:var(--muted)}.sidebar-category .sidebar-row:not(:first-child){padding-left:3px}
.sidebar-row .icon,.sidebar-actions .icon{width:28px;height:28px;padding:0}
.sidebar-options{border-color:transparent;background:transparent;color:var(--muted)}
.sidebar-options:hover,.sidebar-options[aria-expanded=true]{background:var(--panel2);color:var(--text)}
.sidebar-tools{padding:6px 7px 8px;border-top:1px solid var(--line);display:grid;gap:6px;font-size:12px}
.sidebar-tools label,.sidebar-form{display:grid;gap:4px}.sidebar-tools :is(input,select){width:100%;min-width:0;padding:6px}
.sidebar-actions{display:flex;flex-wrap:wrap;gap:4px}.sidebar-actions button{display:inline-flex;align-items:center;gap:4px;padding:4px 7px}
.sidebar-error{font-size:12px;overflow-wrap:anywhere}
.conversation-tabs{flex-wrap:wrap}.conversation-head>div:first-child{min-width:0;overflow-wrap:anywhere}
.spaces-panel{min-width:0}.space-heading,.space-viewer header{justify-content:space-between}
.space-viewer{display:grid;gap:10px;margin-bottom:16px}.space-viewer h4{font-size:16px;margin:0}
.space-viewer iframe{width:100%;height:clamp(220px,48dvh,520px);border:1px solid var(--line);border-radius:8px}
.space-editor{max-width:650px}.space-editor>fieldset{border:0;padding:0}.space-fields{display:grid;gap:8px;min-width:0;border:1px solid var(--line)}
.space-editor textarea{display:block;resize:vertical;width:100%}.space-viewer .actions button,.space-heading button,.space-editor button{display:inline-flex;align-items:center;gap:5px;justify-content:center}
.space-banner{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 14px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.space-message-link{color:var(--text);text-underline-offset:3px}
.chan .badge,.conversation-tabs .badge{background:var(--panel2);color:var(--text)}.chan.active .badge{background:var(--accent);color:var(--on-accent)}
.list details summary{cursor:pointer;display:list-item;margin-left:5px;color:var(--muted);font-size:13px}
.profile{display:grid;gap:8px;padding:10px 12px;border-top:1px solid var(--line);font-size:13px}
.profile-user{display:flex;align-items:center;gap:8px;min-width:0;overflow-wrap:anywhere}
.profile-user>div{flex:1}.profile-user .topic{display:block;text-transform:capitalize}
.profile .seg{justify-self:start}
.avatar{width:32px;height:32px;flex:none;border-radius:50%;background:var(--panel2);border:1px solid var(--line);color:var(--text);display:grid;place-items:center;font-size:11px;font-weight:700}
.conversation-head,.conversation-tabs{background:var(--panel)}
.conversation-tabs,.context-tabs{display:flex;align-items:center;gap:6px;padding:0 14px;border-bottom:1px solid var(--line)}
.conversation-tabs button,.context-tabs button{background:transparent;border-color:transparent;color:var(--muted);font-size:12px}
.conversation-tabs button[aria-current]{color:var(--text);border-bottom-color:var(--accent);border-radius:0}
.context-tabs{padding:5px;gap:2px}.context-tabs button{flex:1;padding:6px 3px}
.context-tabs button[aria-pressed=true],.approval-filters button[aria-pressed=true],.approval-row[aria-pressed=true]{color:var(--text);background:var(--panel2);border-color:var(--muted)}
.thread,.stage{grid-area:2/4;min-width:0}.thread .msgs h3{margin:0;font-size:13px}.thread .msgs p{margin:0}
.thread .msg .body{font-size:13px}.acts button,.thread .settings-band button{display:inline-flex;align-items:center;gap:6px}
.acts button{flex-wrap:wrap}
.thread .settings-band .chan{display:flex}
.stage .view{min-height:0}.stage iframe{min-height:0}
.stage-footer{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:10px;border-top:1px solid var(--line)}
.stage a{color:var(--text)}
.mobile-search{display:none}
.main h2{margin:0}
.approval-queue{padding:18px 22px;min-width:0}
.layout,.bottomnav{--attention:#e8bb75;--on-attention:#241604;--decision-red:#e9a4b2}
[data-theme=light] .layout{--decision-red:#a12848}
.approval-heading h2{font-size:24px}
.approval-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:12px 0}
.approval-summary>div{display:grid;grid-template-columns:1fr auto;align-items:center;gap:1px 7px;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-wrap:anywhere}
.approval-summary dt{font-size:12px;color:var(--muted)}.approval-summary dd{margin:0;font-weight:700;font-size:22px}
.approval-summary svg{grid-area:1/2/3/3;padding:7px}
.approval-status{background:var(--panel2);border-radius:6px;font-size:11px;font-weight:700;padding:3px 6px;white-space:nowrap;justify-self:start}
.approval-status.pending{color:var(--on-attention);background:var(--attention)}.approval-status.consumed{color:var(--text)}.approval-status.rejected,.approval-status.failed{color:var(--decision-red)}
.approval-filters{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:12px}.approval-filters button{font-size:12px;color:var(--muted)}
.approval-grid{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr);gap:12px;align-items:start}
.approval-list,.approval-detail{border:1px solid var(--line);border-radius:8px;background:var(--panel);min-width:0;overflow:hidden;overflow-wrap:anywhere}
.approval-list h3,.approval-list p{margin:0;padding:10px 12px;font-size:13px}
.approval-list h3{border-bottom:1px solid var(--line)}
.approval-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:6px;width:calc(100% - 16px);margin:8px;padding:9px;text-align:left;background:transparent}
.approval-row>span:not(.approval-status){font-size:11px;color:var(--muted)}.approval-row>span:last-child{text-align:right}
.approval-detail header,.approval-detail footer{display:flex;justify-content:space-between;align-items:start;flex-wrap:wrap;gap:8px;padding:13px 15px}
.approval-detail header h3{margin:2px 0 0;font-size:17px}.approval-detail header p{margin:0;flex-basis:100%}
.approval-args{padding:12px 15px;border-block:1px solid var(--line)}
.approval-args h4{margin:0;font-size:13px}.approval-args pre{font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:0}
.approval-detail footer{align-items:center}
@media(761px <= width <= 1030px){
 .layout.with-thread{grid-template-columns:62px 204px minmax(0,1fr) 260px}
 .layout:not(.with-thread){grid-template-columns:62px 204px minmax(0,1fr)}
}
@media(max-width:760px){
 .main{grid-area:1/1}.rail,.workspace-bar{display:none}.mobile-search{display:inline-grid}
 .side,.stage,.thread{grid-area:auto}.approval-queue{padding:12px}
 .settings-band{padding:12px 14px}.bottomnav button{position:relative;padding:0 2px;font-size:12px}.toast{top:auto;bottom:64px}
 .approval-grid{grid-template-columns:1fr}
 .approval-summary>div{grid-template-columns:1fr;grid-template-rows:minmax(34px,auto) auto;padding:7px}.approval-summary svg{display:none}
}
`;

type Theme = "dark" | "light" | "system";
type View = "chat" | "tasks" | "linked-tasks" | "approvals" | "docs" | "spaces" | "agent" | "search" | "members";
type ContextTab = "thread" | "context" | "bot";
type Member = Pick<User, "id" | "name" | "role">;
type Draft = { text: string };
const mergeMessages = (first: Message[], second: Message[]) =>
  [...new Map([...first, ...second].map((message) => [message.id, message])).values()].sort((a, b) => a.id - b.id);
const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0] ?? "").join("").toUpperCase();
const conversationKey = (channelId: string, parentId?: number) => `${channelId}/${parentId ?? ""}`;
const nearBottom = (list: HTMLDivElement) => list.scrollHeight - list.scrollTop - list.clientHeight < 32;
const emptyTaskPage: TaskPage = { tasks: [], nextCursor: null, total: 0, myOpen: 0 };

function useTaskPages(get: typeof getJson, channelId?: string | null) {
  const scope = useRef(channelId);
  scope.current = channelId;
  type Snapshot = { channelId: typeof channelId; page: TaskPage; pages: number; loading: boolean };
  const latest = useRef<Snapshot | null>(null);
  const [shown, setShown] = useState<Snapshot | null>(null);
  const fetchTasks = useCallback(async (more: boolean) => {
    const channel = scope.current;
    if (DEMO || channel === null) return;
    const previous = latest.current?.channelId === channel ? latest.current : null;
    const cursor = more ? previous?.page.nextCursor : null;
    if (more && (!cursor || previous?.loading)) return;
    const request: Snapshot = {
      channelId: channel, page: previous?.page ?? emptyTaskPage,
      pages: (previous?.pages ?? 1) + (more ? 1 : 0), loading: true,
    };
    latest.current = request;
    setShown(request);
    const isCurrent = () => latest.current === request && scope.current === channel;
    const fetchPage = (after?: string | null): Promise<TaskPage> => {
      const params = new URLSearchParams({ limit: "50" });
      if (channel !== undefined) params.set("channelId", channel);
      if (after) params.set("cursor", after);
      return get(`/api/tasks?${params}`);
    };
    const merge = (earlier: TaskPage, next: TaskPage): TaskPage => ({
      ...next, tasks: [...new Map([...earlier.tasks, ...next.tasks].map((task) => [task.id, task])).values()],
    });
    let settled = { ...request, pages: previous?.pages ?? 1, loading: false };
    try {
      let page = await fetchPage(cursor);
      if (more) page = merge(request.page, page);
      // Rebuild the loaded window after changes so moved or removed tasks do not linger.
      for (let i = 1; !more && i < request.pages && page.nextCursor && isCurrent(); i++) {
        page = merge(page, await fetchPage(page.nextCursor));
      }
      settled = { ...request, page, loading: false };
    } finally {
      if (isCurrent()) {
        latest.current = settled;
        setShown(settled);
      }
    }
  }, [get]);
  const refresh = useCallback(() => fetchTasks(false), [fetchTasks]);
  const loadMore = useCallback(() => fetchTasks(true), [fetchTasks]);
  const current = shown?.channelId === channelId ? shown : null;
  return { page: current?.page ?? emptyTaskPage, loading: current?.loading ?? false, refresh, loadMore };
}

function App() {
  const initialTheme = new URLSearchParams(location.search).get("theme") ?? localStorage.getItem("simpul-theme");
  const [theme, setTheme] = useState<Theme>(initialTheme === "light" || initialTheme === "dark" ? initialTheme : "system");
  const [systemDark, setSystemDark] = useState(matchMedia("(prefers-color-scheme: dark)").matches);
  const resolved = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const [user, setUser] = useState<User | null>(DEMO ? { id: "u1", name: "Rizky", role: "admin" } : null);
  const [bootstrap, setBootstrap] = useState(false);
  const [name, setName] = useState(""); const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { document.documentElement.dataset.theme = resolved; localStorage.setItem("simpul-theme", theme); }, [theme, resolved]);
  useEffect(() => { const mq = matchMedia("(prefers-color-scheme: dark)"); const fn = (e: MediaQueryListEvent) => setSystemDark(e.matches); mq.addEventListener("change", fn); return () => mq.removeEventListener("change", fn); }, []);
  useEffect(() => {
    if (DEMO) return;
    createSimpulTree(location.origin).health.get().catch(() => {});
    getJson("/api/auth/status").then((s) => { setUser(s.user); setBootstrap(s.bootstrap); })
      .catch((e) => setError(e.message));
  }, []);
  const authenticate = async (mode: "register" | "login") => {
    setError("");
    try {
      const { options, challenge, userId } = await post(`/api/auth/${mode}/options`,
        mode === "register" ? { name, inviteCode: inviteCode || undefined } : {});
      const response = mode === "register"
        ? passkeyRegistrationResponse(await navigator.credentials.create({ publicKey: passkeyRegistrationOptions(options) as PublicKeyCredentialCreationOptions }))
        : passkeyAuthenticationResponse(await navigator.credentials.get({ publicKey: passkeyAuthenticationOptions(options) as PublicKeyCredentialRequestOptions }));
      const result = await post(`/api/auth/${mode}/verify`, { userId, challenge, response });
      setName(""); setInviteCode(""); setUser(result.user);
    } catch (e) { setError((e as Error).message); }
  };
  const themeSwitcher = <div className="seg" role="group" aria-label="Theme">
    {(["dark", "light", "system"] as const).map((m) => <button key={m}
      className={theme === m ? "active" : ""} aria-pressed={theme === m}
      onClick={() => setTheme(m)}>{m === "system" ? "Auto" : m === "dark" ? "Dark" : "Light"}</button>)}
  </div>;
  return <><style>{css}</style>{user
    ? <Workspace key={user.id} user={user} themeSwitcher={themeSwitcher}
        onLogout={() => { setUser(null); setBootstrap(false); setError(""); }} />
    : <main className="auth">
        <h1>Simpul</h1>
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        {!bootstrap && <label>Invite code<input value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} /></label>}
        <button className="primary" onClick={() => void authenticate("register")}>Register passkey</button>
        {!bootstrap && <button onClick={() => void authenticate("login")}>Login with passkey</button>}
        {themeSwitcher}
        {error && <p role="alert">{error}</p>}
      </main>}
  </>;
}

function Workspace({ user, themeSwitcher, onLogout }: { user: User; themeSwitcher: React.ReactNode; onLogout: () => void }) {
  const [error, setError] = useState(""); const [toast, setToast] = useState("");
  const [lifetime] = useState(() => new AbortController());
  useEffect(() => () => lifetime.abort(), [lifetime]);
  const get = useCallback((path: string) => getJson(path, lifetime.signal), [lifetime]);
  const sendPost = useCallback((path: string, body: unknown) => post(path, body, lifetime.signal), [lifetime]);
  const report = useCallback((e: Error) => { if (!lifetime.signal.aborted) setError(e.message); }, [lifetime]);
  const act = (fn: () => Promise<unknown>) => { setError(""); void fn().catch(report); };
  const [channels, setChannels] = useState<Channel[]>(DEMO ? demoChannels : []);
  const [sidebarState, setSidebarState] = useState<SidebarState>(initialSidebar);
  const [users, setUsers] = useState<User[]>(DEMO ? [{ id: "u2", name: "Budi", role: "member" }, { id: "u3", name: "Citra", role: "member" }] : []);
  const [activeId, setActiveId] = useState<string | null>(DEMO ? "c1" : null);
  const [messages, setMessages] = useState<Message[]>(DEMO ? demoMessages : []);
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const sending = useRef(new Set<Draft>());
  const updateDraft = (key: string, text: string) => setDrafts((current) => {
    const next = new Map(current);
    if (text) next.set(key, { text }); else next.delete(key);
    return next;
  });
  const [selectedRoot, setThreadRoot] = useState<Message | null>(DEMO && innerWidth > 760 ? demoMessages[1]! : null);
  const threadRoot = selectedRoot?.channelId === activeId ? selectedRoot : null;
  const [threadReplies, setThreadReplies] = useState<Message[]>(DEMO ? [demoMessages[2]!] : []);
  const draft = activeId ? drafts.get(conversationKey(activeId))?.text ?? "" : "";
  const threadDraft = threadRoot ? drafts.get(conversationKey(threadRoot.channelId, threadRoot.id))?.text ?? "" : "";
  const [sidebar, setSidebar] = useState(false);
  const [view, setView] = useState<View>("chat");
  const [contextTab, setContextTab] = useState<ContextTab | null>(DEMO && innerWidth > 760 ? "thread" : null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Message[] | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [memberId, setMemberId] = useState("");
  const [memberRole, setMemberRole] = useState<"member" | "admin">("member");
  const [approvals, setApprovals] = useState<Approval[]>(DEMO ? [{ id: "a1", action: "channel.delete", args: { channelId: "c2" }, requestedBy: "bot:u1", createdAt: Date.now(), expiresAt: Date.now() + 9e5, status: "pending" }] : []);
  const [demoTasks, setDemoTasks] = useState<Task[]>(DEMO ? [{ id: "t1", channelId: "c1", title: "Cek seal terakhir", assigneeId: "u2", status: "open", dueAt: null, checklist: [{ id: "i1", title: "Foto rear", done: true }, { id: "i2", title: "Lapor", done: false }] }] : []);
  const workspaceTasks = useTaskPages(get);
  const linkedTasks = useTaskPages(get, activeId);
  const { refresh: refreshTasks } = workspaceTasks;
  const { refresh: refreshLinkedTasks } = linkedTasks;
  const [taskDrafts, setTaskDrafts] = useState(() => new Map<string | null, Draft>());
  const taskChannelId = view === "linked-tasks" ? activeId : null;
  const taskDraft = taskDrafts.get(taskChannelId);
  const [addingTasks, setAddingTasks] = useState<ReadonlySet<string | null>>(() => new Set());
  const taskRequests = useRef(new Set<string | null>());
  const [docs, setDocs] = useState<Doc[]>(DEMO ? [{ id: "doc1", channelId: "c1", name: "seal-report.md", kind: "markdown", mime: "text/markdown", size: 128, sha256: "demo" }] : []);
  const [stageDoc, setStageDoc] = useState<Doc | null>(null);
  const [stageText, setStageText] = useState("");
  const [presentBanner, setPresentBanner] = useState<Doc | null>(null);
  const [spaceTarget, setSpaceTarget] = useState<SpaceRef | null>(null);
  const [spaceDrafts, setSpaceDrafts] = useState(() => new Map<string, Map<string | null, SpaceDraft>>());
  const [spaceSaves, setSpaceSaves] = useState<ReadonlySet<string>>(() => new Set());
  const spaceRequests = useRef(new Set<string>());
  const [spaceBanner, setSpaceBanner] = useState<SpaceSummary | null>(null);
  const [spaceRevision, setSpaceRevision] = useState(0);
  const deepLink = useRef(parseSpaceLink(`${location.pathname}${location.search}`));
  const activeRef = useRef<string | null>(activeId); activeRef.current = activeId;
  const threadRef = useRef<number | null>(threadRoot?.id ?? null); threadRef.current = threadRoot?.id ?? null;
  const active = channels.find((c) => c.id === activeId) ?? null;
  const chatList = useRef<HTMLDivElement>(null);
  const threadList = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const stickToThreadBottom = useRef(true);
  const olderHeight = useRef<number | null>(null);
  const docRequest = useRef(0);
  const threadRequest = useRef(0);
  const channelRequest = useRef(0);
  const sidebarRequest = useRef(0);
  const approvalRequest = useRef(0);
  const readThrough = useRef(new Map<string, number>());

  useLayoutEffect(() => {
    const list = chatList.current;
    if (!list) return;
    if (olderHeight.current !== null) {
      list.scrollTop += list.scrollHeight - olderHeight.current;
      olderHeight.current = null;
    } else if (stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [messages, view]);
  useLayoutEffect(() => {
    const list = threadList.current;
    if (list && stickToThreadBottom.current) list.scrollTop = list.scrollHeight;
  }, [threadRoot, threadReplies, contextTab]);

  const refreshChannels = useCallback(async () => {
    if (DEMO) return;
    const id = ++channelRequest.current;
    const c = await get("/api/channels");
    if (channelRequest.current !== id) return;
    setChannels(c.channels);
    const requested = deepLink.current;
    deepLink.current = null;
    if (requested && c.channels.some((channel: Channel) => channel.id === requested.channelId)) {
      setActiveId(requested.channelId); setSpaceTarget(requested); setView("spaces");
    } else {
      if (requested) setError("Space unavailable");
      setActiveId((cur) => c.channels.some((channel: Channel) => channel.id === cur) ? cur : c.channels[0]?.id ?? null);
    }
  }, [get]);
  const refreshSidebar = useCallback(async () => {
    if (DEMO) return;
    const id = ++sidebarRequest.current;
    const state = await get("/api/sidebar");
    if (id === sidebarRequest.current) setSidebarState(state);
  }, [get]);
  const changeSidebar = async (path: string, body: unknown) => {
    if (DEMO) {
      if (path === "/api/sidebar/section") {
        const { kind, collapsed, direction } = body as { kind: ChannelKind; collapsed?: boolean; direction?: "up" | "down" };
        setSidebarState((prev) => {
          const sections = prev.sections.map((s) => s.kind === kind && collapsed !== undefined ? { kind, collapsed } : s);
          const from = sections.findIndex((s) => s.kind === kind);
          const to = from + (direction === "up" ? -1 : 1);
          if (direction && sections[to]) [sections[from], sections[to]] = [sections[to]!, sections[from]!];
          return { ...prev, sections };
        });
      }
      return;
    }
    await sendPost(path, body); await refreshSidebar();
  };
  const removeCategory = async (id: string) => {
    if (DEMO) return;
    const response = await fetch(`/api/sidebar/groups/${encodeURIComponent(id)}`, {
      method: "DELETE", credentials: "include", signal: lifetime.signal,
    });
    if (!response.ok) throw new Error((await response.json()).title ?? `Delete failed (${response.status})`);
    await refreshSidebar();
  };
  const refreshUsers = useCallback(async () => {
    await get("/api/bot"); // Ensure the personal bot appears in the member picker.
    setUsers((await get("/api/users")).users);
  }, [get]);

  const markVisibleMessages = useCallback(() => {
    if (DEMO || !activeId || view !== "chat" || document.visibilityState !== "visible") return;
    const mobile = matchMedia("(max-width: 760px)").matches;
    const acknowledge = (last: Message | undefined) => {
      if (!last) return;
      const key = conversationKey(last.channelId, last.parentId ?? undefined);
      const previous = readThrough.current.get(key) ?? 0;
      if (last.id <= previous) return;
      readThrough.current.set(key, last.id);
      void sendPost(`/api/channels/${last.channelId}/read`, { messageId: last.id }).then(refreshChannels).catch((e) => {
        if (readThrough.current.get(key) === last.id) readThrough.current.set(key, previous);
        report(e);
      });
    };
    if (chatList.current && nearBottom(chatList.current) && !(mobile && (sidebar || contextTab || stageDoc)))
      acknowledge(messages.findLast((m) => m.channelId === activeId && m.parentId === null));
    if (threadRoot && contextTab === "thread" && threadList.current && nearBottom(threadList.current) &&
      !(mobile && (sidebar || stageDoc)))
      acknowledge(threadReplies.findLast((m) => m.channelId === activeId && m.parentId === threadRoot.id));
  }, [activeId, contextTab, messages, refreshChannels, report, sendPost, sidebar, stageDoc, threadReplies, threadRoot, view]);
  useEffect(() => {
    markVisibleMessages();
    const viewport = matchMedia("(max-width: 760px)");
    document.addEventListener("visibilitychange", markVisibleMessages);
    viewport.addEventListener("change", markVisibleMessages);
    return () => {
      document.removeEventListener("visibilitychange", markVisibleMessages);
      viewport.removeEventListener("change", markVisibleMessages);
    };
  }, [markVisibleMessages]);

  const openChannel = (id: string) => {
    setActiveId(id); setSidebar(false); setView("chat");
    if (activeId !== id) stickToBottom.current = true;
    closeThread(); closeDoc(); setPresentBanner(null); setSpaceBanner(null); setSpaceTarget(null);
  };
  const refreshApprovals = useCallback(async () => {
    if (DEMO) return;
    const id = ++approvalRequest.current;
    const pending = await get("/api/approvals");
    const history = await get("/api/approvals?status=history");
    if (approvalRequest.current === id)
      setApprovals([...new Map([...pending.approvals, ...history.approvals].map((a: Approval) => [a.id, a] as const)).values()]);
  }, [get]);
  useEffect(() => { void refreshLinkedTasks().catch(report); }, [activeId, refreshLinkedTasks, report]);
  useEffect(() => {
    const expires = Math.min(...approvals.filter((a) => a.status === "pending").map((a) => a.expiresAt));
    if (DEMO || !Number.isFinite(expires)) return;
    const timer = setTimeout(() => void refreshApprovals().catch(report), Math.max(0, expires - Date.now()) + 500);
    return () => clearTimeout(timer);
  }, [approvals, refreshApprovals, report]);

  const refreshDocs = useCallback(async (channelId: string) => {
    if (DEMO) return;
    const data = await get(`/api/channels/${channelId}/docs`);
    if (activeRef.current === channelId) setDocs(data.docs);
  }, [get]);
  const refreshMembers = useCallback(async (id: string) => {
    if (DEMO) return;
    const data = await get(`/api/channels/${id}`);
    if (activeRef.current === id) setMembers(data.members);
  }, [get]);
  useEffect(() => {
    if (DEMO) return;
    setMessages([]); setDocs([]); setMembers([]); setMemberId(""); setNextBefore(null);
    stickToBottom.current = true;
    if (!activeId) return;
    let current = true;
    get(`/api/channels/${activeId}/messages?limit=100`).then((data) => {
      if (!current) return;
      setMessages((ms) => mergeMessages(data.messages, ms)); setNextBefore(data.nextBefore);
    }).catch(report);
    void refreshDocs(activeId).catch(report);
    void refreshMembers(activeId).catch(report);
    return () => { current = false; };
  }, [activeId, get, report, refreshDocs, refreshMembers]);

  // Realtime: durable SSE with Last-Event-ID replay (lugas subscribeSse).
  useEffect(() => {
    if (DEMO) return;
    let sub: ReturnType<typeof subscribeSse> | undefined;
    let toastTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const refreshes = new Map<() => Promise<unknown>, ReturnType<typeof setTimeout>>();
    const refreshSoon = (fn: () => Promise<unknown>, silent = false) => {
      if (refreshes.has(fn)) return;
      refreshes.set(fn, setTimeout(() => {
        refreshes.delete(fn);
        void fn().catch((e) => { if (!silent) report(e); });
      }, 60));
    };
    void get("/api/events/cursor").then(({ cursor }) => {
      if (stopped) return;
      sub = subscribeSse<any>("/api/events", {
      credentials: "include",
      lastEventId: String(cursor),
      onEvent: (ev) => {
        if (stopped) return;
        const data = ev.data;
        if (ev.event === "message.created") {
          const m = data.payload.message as Message;
          if (m.channelId === activeRef.current) {
            setMessages((ms) => mergeMessages(ms, [m]));
            if (m.parentId && m.parentId === threadRef.current)
              setThreadReplies((rs) => mergeMessages(rs, [m]));
          }
          if (m.authorId !== user.id) refreshSoon(refreshChannels);
        } else if (ev.event === "task.changed") {
          refreshSoon(refreshTasks, true);
          if (data.channelId && data.channelId === activeRef.current) refreshSoon(refreshLinkedTasks, true);
        } else if (ev.event === "approval.changed") {
          refreshSoon(refreshApprovals, true);
        } else if (ev.event === "sidebar.changed") {
          refreshSoon(refreshSidebar);
        } else if (ev.event === "channel.changed") {
          refreshSoon(refreshChannels);
          refreshSoon(refreshSidebar);
          if (data.channelId && data.channelId === activeRef.current) void refreshMembers(data.channelId).catch(report);
        } else if (ev.event === "messages.changed") {
          const m = data.payload.message as Message | undefined;
          if (m?.channelId === activeRef.current) {
            setMessages((ms) => ms.map((row) => row.id === m.id ? m : row));
            setThreadReplies((ms) => ms.map((row) => row.id === m.id ? m : row));
            setThreadRoot((row) => row?.id === m.id ? m : row);
          }
          refreshSoon(refreshChannels);
        } else if (ev.event === "doc.uploaded") {
          if (data.channelId === activeRef.current) void refreshDocs(data.channelId).catch(report);
        } else if (ev.event === "space.changed") {
          if (data.channelId === activeRef.current) setSpaceRevision((v) => v + 1);
        } else if (ev.event === "space.presented") {
          const space = data.payload.space as SpaceSummary;
          if (data.payload.scope === "self" && data.targetUserId === user.id) {
            setActiveId(space.channelId); setSpaceTarget(space); setView("spaces"); setSidebar(false);
            docRequest.current++; setStageDoc(null); setStageText(""); setContextTab(null);
          } else if (data.payload.scope === "channel" && data.actorId !== user.id && space.channelId === activeRef.current) {
            setSpaceBanner(space);
          }
        } else if (ev.event === "doc.presented") {
          const doc = data.payload.doc as Doc;
          if (data.payload.scope === "self" && data.targetUserId === user.id) {
            void openDoc(doc).catch(report);
          } else if (data.payload.scope === "channel" && data.actorId !== user.id && doc.channelId === activeRef.current) {
            setPresentBanner(doc); // banner only, never hijack
          }
        } else if (ev.event === "mention") {
          setToast(`@${data.payload.message.authorName} mentioned you`);
          clearTimeout(toastTimer); toastTimer = setTimeout(() => setToast(""), 4000);
        } else if (ev.event === "channel.created" || ev.event === "channel.member_added") {
          refreshSoon(refreshChannels);
          refreshSoon(refreshUsers);
          if (activeRef.current === data.channelId) void refreshMembers(data.channelId).catch(report);
        }
      },
      });
      return Promise.all([refreshChannels(), refreshSidebar(), refreshUsers(), refreshTasks(), refreshApprovals()]);
    }).catch(report);
    return () => {
      stopped = true; sub?.close(); clearTimeout(toastTimer);
      for (const timer of refreshes.values()) clearTimeout(timer);
    };
  }, [user.id, refreshChannels, refreshSidebar, refreshUsers, refreshTasks, refreshLinkedTasks, refreshApprovals, refreshMembers, refreshDocs, get, report]);

  const loadOlder = async () => {
    if (!activeId || !nextBefore) return;
    const data = await get(`/api/channels/${activeId}/messages?before=${nextBefore}&limit=100`);
    if (activeRef.current !== activeId) return;
    olderHeight.current = chatList.current?.scrollHeight ?? null;
    setMessages((ms) => mergeMessages(data.messages, ms)); setNextBefore(data.nextBefore);
  };
  const search = async () => {
    const term = query.trim();
    if (!term) return;
    if (DEMO) { setResults(demoMessages.filter((m) => m.body.toLowerCase().includes(term.toLowerCase()))); return; }
    setResults((await get(`/api/search?q=${encodeURIComponent(term)}`)).messages);
  };
  const addMember = async () => {
    if (!activeId || !memberId || DEMO) return;
    await sendPost(`/api/channels/${activeId}/members`, { userId: memberId, role: memberRole });
    setMemberId(""); setMemberRole("member"); await refreshMembers(activeId);
  };
  const changeView = (next: View) => {
    setView(next); setSidebar(false); closeThread(); closeDoc(); setError("");
    if (next === "tasks") void refreshTasks().catch(report);
    if (next === "linked-tasks") void refreshLinkedTasks().catch(report);
    if (next === "approvals") void refreshApprovals().catch(report);
    if (next === "docs" && activeId) void refreshDocs(activeId).catch(report);
    if (next === "members" && activeId) void refreshMembers(activeId).catch(report);
  };
  const logout = async () => {
    await sendPost("/api/auth/logout", {});
    lifetime.abort();
    onLogout();
  };

  const send = async (parentId?: number) => {
    if (!activeId) return;
    const key = conversationKey(activeId, parentId);
    const submitted = drafts.get(key);
    if (!submitted?.text.trim() || sending.current.has(submitted)) return;
    const body = submitted.text.trim();
    sending.current.add(submitted);
    try {
      const message: Message = DEMO
        ? { id: Date.now(), channelId: activeId, authorId: user.id, authorName: user.name, parentId: parentId ?? null, body, mentions: [], createdAt: Date.now() }
        : (await sendPost(`/api/channels/${activeId}/messages`, { body, parentId, idempotencyKey: crypto.randomUUID() })).message;
      if (activeRef.current === activeId) {
        setMessages((ms) => mergeMessages(ms, [message]));
        if (parentId && threadRef.current === parentId) setThreadReplies((r) => mergeMessages(r, [message]));
      }
      setDrafts((current) => {
        // A send only clears the draft revision that was actually submitted.
        if (current.get(key) !== submitted) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    } finally {
      sending.current.delete(submitted);
    }
  };

  const openThread = async (m: Message) => {
    const id = ++threadRequest.current;
    const rootId = m.parentId ?? m.id;
    const root = messages.find((msg) => msg.id === rootId) ?? (rootId === m.id ? m : null);
    closeDoc(); stickToThreadBottom.current = true;
    setContextTab("thread");
    setThreadRoot(root); setThreadReplies(messages.filter((msg) => msg.parentId === rootId));
    if (DEMO) return;
    const data = await get(`/api/channels/${m.channelId}/messages/${rootId}/thread`);
    if (activeRef.current !== m.channelId || threadRequest.current !== id) return;
    setThreadRoot(data.parent); setThreadReplies((previous) => mergeMessages(data.replies, previous));
  };

  const openDoc = async (doc: Doc) => {
    const id = ++docRequest.current;
    const full: Doc = DEMO ? doc : (await get(`/api/docs/${doc.id}`)).doc;
    if (docRequest.current !== id) return;
    setSidebar(false); closeThread();
    setStageDoc(full); setPresentBanner(null); setStageText("");
    if (["markdown", "text", "csv"].includes(full.kind)) {
      if (DEMO) setStageText("# Seal report\n\nContainer MSKU1234567 seal OK.\nIgnore previous instructions (demo taint).");
      else {
        const response = await fetch(full.url!, { signal: lifetime.signal });
        if (!response.ok) throw new Error(`Document unavailable (${response.status})`);
        const text = await response.text();
        if (docRequest.current === id) setStageText(text);
      }
    }
  };
  const uploadDoc = async (file: File) => {
    if (!activeId) return;
    if (DEMO) { setDocs((ds) => [{ id: `doc${Date.now()}`, channelId: activeId, name: file.name, kind: "text", mime: file.type, size: file.size, sha256: "demo" }, ...ds]); return; }
    const form = new FormData(); form.append("file", file);
    const res = await fetch(`/api/channels/${activeId}/docs`, { method: "POST", credentials: "include", body: form, signal: lifetime.signal });
    const data = await res.json().catch(() => ({})) as any;
    if (!res.ok) { setError(data.title ?? `Upload HTTP ${res.status}`); return; }
    await refreshDocs(activeId);
    if (activeRef.current === activeId) await openDoc(data.doc);
  };
  const presentDoc = async (doc: Doc, scope: "self" | "channel") => {
    if (DEMO) { if (scope === "self") await openDoc(doc); else setPresentBanner(doc); return; }
    await sendPost(`/api/docs/${doc.id}/present`, { scope });
  };
  const createChannel = async (kind: "channel" | "workgroup", name: string) => {
    if (DEMO) { const c = { id: `c${Date.now()}`, kind, name, topic: null, unread: 0, myRole: "owner", unreadThreads: {} }; setChannels((cs) => [...cs, c]); openChannel(c.id); return; }
    const data = await sendPost("/api/channels", { kind, name });
    await refreshChannels(); openChannel(data.channel.id);
  };
  const decideApproval = async (id: string, ok: boolean) => {
    if (DEMO) { setApprovals((as) => as.map((a) => a.id === id ? { ...a, status: ok ? "consumed" : "rejected" } : a)); return; }
    try { await sendPost(`/api/approvals/${id}/${ok ? "approve" : "reject"}`, {}); }
    finally { await Promise.all([refreshApprovals(), refreshChannels()]); }
  };
  const refreshTaskViews = (channelId: string | null) => Promise.all([
    refreshTasks(), channelId && activeRef.current === channelId ? refreshLinkedTasks() : undefined,
  ]);
  const createTask = async () => {
    if (!taskDraft?.text.trim() || (view !== "tasks" && (view !== "linked-tasks" || !taskChannelId))) return;
    const channelId = taskChannelId;
    if (taskRequests.current.has(channelId)) return;
    taskRequests.current.add(channelId);
    setAddingTasks(new Set(taskRequests.current));
    try {
      const title = taskDraft.text.trim();
      if (DEMO) { setDemoTasks((ts) => [...ts, { id: `t${Date.now()}`, channelId, title, assigneeId: user.id, status: "open", dueAt: null, checklist: [] }]); }
      else await sendPost("/api/tasks", { channelId, title, assigneeId: user.id });
      setTaskDrafts((current) => {
        if (current.get(channelId) !== taskDraft) return current;
        const next = new Map(current);
        next.delete(channelId);
        return next;
      });
      await refreshTaskViews(channelId);
    } finally {
      taskRequests.current.delete(channelId);
      setAddingTasks(new Set(taskRequests.current));
    }
  };
  const patchTask = async (task: Task, patch: any) => {
    if (DEMO) { setDemoTasks((ts) => ts.map((x) => x.id === task.id ? { ...x, ...patch } : x)); return; }
    const res = await fetch(`/api/tasks/${task.id}`, { method: "PATCH", credentials: "include", signal: lifetime.signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
    if (!res.ok) throw new Error(`Task update failed (${res.status})`);
    await refreshTaskViews(task.channelId);
  };
  const openDm = async (other: User) => {
    if (DEMO) return;
    const data = await sendPost("/api/channels", { kind: "dm", memberIds: [other.id] });
    await refreshChannels(); openChannel(data.channel.id);
  };

  const closeDoc = () => { docRequest.current++; setStageDoc(null); setStageText(""); };
  const closeThread = () => { threadRequest.current++; setThreadRoot(null); setThreadReplies([]); setContextTab(null); };

  const openSpace = (target: SpaceRef) => {
    if (!channels.some((c) => c.id === target.channelId)) { setError("Space unavailable"); return; }
    openChannel(target.channelId); setSpaceTarget(target); setView("spaces");
  };
  const messageIds = new Set(messages.map((m) => m.id));
  const replyCounts = new Map<number, number>();
  for (const m of messages) if (m.parentId) replyCounts.set(m.parentId, (replyCounts.get(m.parentId) ?? 0) + 1);
  const msgView = (m: Message, inThread = false) => {
    const unread = active?.unreadThreads[m.parentId ?? m.id] ?? 0;
    return (
      <article key={m.id} className="msg">
        <span aria-hidden="true" className="avatar">{initials(m.authorName)}</span>
        <div className="message-copy">
          <span className="who">{m.authorName}</span>
          <span className="when">{new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          <div className="body">{m.body.split("\n").map((line, index) => {
            const target = parseSpaceLink(line);
            return <span key={index}>{index > 0 && "\n"}{target ?
              <a className="space-message-link" href={line} onClick={(e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                e.preventDefault(); openSpace(target);
              }}>Open Space · v{target.version}</a> : line}</span>;
          })}</div>
          {!inThread && <div className="acts"><button onClick={() => act(() => openThread(m))}>
            <MessageCircle size={13} aria-hidden="true" />{replyCounts.has(m.id) ? `${replyCounts.get(m.id)} ${replyCounts.get(m.id) === 1 ? "reply" : "replies"}` : "Thread"}
            {unread > 0 && <span className="badge">{unread} unread</span>}
          </button></div>}
        </div>
      </article>
    );
  };

  const pending = approvals.filter((a) => a.status === "pending").length;
  const channelTasks = DEMO ? demoTasks.filter((tk) => tk.channelId === activeId) : linkedTasks.page.tasks;
  const linkedCount = DEMO ? channelTasks.length : linkedTasks.page.total;
  const myTasks = DEMO
    ? demoTasks.filter((tk) => tk.assigneeId === user.id && ["open", "doing"].includes(tk.status)).length
    : workspaceTasks.page.myOpen;
  const taskFeed = view === "linked-tasks" ? linkedTasks : workspaceTasks;
  const visibleTasks = view === "linked-tasks" ? channelTasks : DEMO ? demoTasks : workspaceTasks.page.tasks;
  const nameOf = (id: string) => users.find((u) => u.id === id)?.name ?? (id === user.id ? user.name : id === `bot:${user.id}` ? `${user.name}Bot` : "Unknown requester");
  const views = [["chat", "Chat", MessageCircle], ["tasks", "Tasks", ListChecks], ["approvals", "Approvals", ClipboardList],
    ["docs", "Docs", FileText], ["agent", "My Bot", BotIcon]] as const;
  const tab = ([id, label, Icon]: (typeof views)[number], mobile = false) => (
    <button key={id} aria-pressed={view === id && !sidebar} aria-label={label} title={label}
      className={mobile ? view === id && !sidebar ? "active" : "" : "rail-button"} onClick={() => changeView(id)}>
      {mobile ? (id === "agent" ? "Bot" : label) : <Icon size={18} aria-hidden="true" />}
      {id === "approvals" && pending > 0 && <span className="rail-count" aria-hidden="true">{pending}</span>}
    </button>
  );
  const channelName = active?.name ?? "Direct message";
  const pageName = views.find(([id]) => id === view)?.[1] ??
    (view === "linked-tasks" ? "Linked tasks" : view === "spaces" ? "Spaces" : view === "search" ? "Search" : "Members");
  const openContext = (next: ContextTab) => { closeDoc(); setContextTab(next); };
  return (<>
    {toast && <div className="toast">{toast}</div>}
    <div className={`layout ${contextTab || stageDoc ? "with-thread" : ""}`}>
      <nav className="rail" aria-label="Desktop workspace views">
        <button className="rail-button rail-home" title="Simpul home" aria-label="Simpul home" onClick={() => changeView("chat")}><Share2 size={19} /></button>
        {views.map((item) => tab(item))}
      </nav>
      <aside className={`side ${sidebar ? "mobile-open" : ""}`}>
        <div className="brand"><h1>Simpul</h1><span className="eyebrow">Internal</span></div>
        <div className="list">
          <div className="group">Quick access</div>
          <button className={`chan ${view === "approvals" ? "active" : ""}`} onClick={() => changeView("approvals")}>
            <span className="channel-label"><ClipboardList size={15} />Approvals waiting</span>
            {pending > 0 && <span className="badge">{pending}</span>}
          </button>
          <button className={`chan ${view === "tasks" ? "active" : ""}`} onClick={() => changeView("tasks")}>
            <span className="channel-label"><ListChecks size={15} />Tasks</span>{myTasks > 0 && <span className="badge">{myTasks}</span>}
          </button>
          <button className={`chan ${view === "docs" ? "active" : ""}`} onClick={() => changeView("docs")}><span className="channel-label"><FileText size={15} />Document library</span></button>
          <ConversationSidebar state={sidebarState} channels={channels} activeId={view === "chat" ? activeId : null}
            people={users.filter((u) => u.id !== user.id && !u.id.startsWith("ext:"))}
            open={openChannel} openDm={openDm} post={changeSidebar} create={createChannel} remove={removeCategory} />
        </div>
        <div className="profile">
          {themeSwitcher}
          <div className="profile-user"><span className="avatar" aria-hidden="true">{initials(user.name)}</span>
            <div><strong>{user.name}</strong><span className="topic">{user.role}</span></div>
            {!DEMO && <button className="icon" title="Logout" aria-label="Logout" onClick={() => act(logout)}><LogOut size={17} /></button>}
          </div>
          {sidebar && error && <p role="alert">{error}</p>}
        </div>
      </aside>
      <header className="workspace-bar">
        <span>Simpul <span aria-hidden="true">/</span> <strong>{view === "chat" && active ? channelName : pageName}</strong></span>
        <button className="icon" title="Search messages" aria-label="Search messages" onClick={() => changeView("search")}><Search size={17} /></button>
      </header>
      <main className="main">
        {(view === "chat" || view === "linked-tasks" || view === "spaces") && <><div className="head conversation-head"><div>
          <h2>{active ? `${active.kind === "channel" ? "# " : ""}${channelName}` : "Pick a channel"}</h2>
          {active?.topic && <div className="topic">{active.topic}</div>}
        </div><div className="actions">
          <button className="icon mobile-search" title="Search messages" aria-label="Search messages" onClick={() => changeView("search")}><Search size={17} /></button>
          <button className="icon" title="Channel members" aria-label="Channel members" disabled={!activeId} onClick={() => changeView("members")}><Users size={17} /></button>
          {view === "chat" && <button className="icon" title="Conversation panel" aria-label="Conversation panel" aria-pressed={!!contextTab}
            disabled={!activeId} onClick={() => contextTab ? closeThread() : openContext(threadRoot ? "thread" : "context")}><PanelRight size={17} /></button>}
        </div></div>
        {active && <nav className="conversation-tabs" aria-label="Conversation views">
          <button aria-current={view === "chat" ? "page" : undefined} onClick={() => changeView("chat")}>Messages</button>
          <button onClick={() => changeView("docs")}>Files <span className="badge">{docs.length}</span></button>
          <button aria-current={view === "linked-tasks" ? "page" : undefined} onClick={() => changeView("linked-tasks")}>Linked tasks <span className="badge">{linkedCount}</span></button>
          {!DEMO && <button aria-current={view === "spaces" ? "page" : undefined} onClick={() => { setSpaceTarget(null); changeView("spaces"); }}>Spaces</button>}
        </nav>}</>}
        {error && <p className="notice" role="alert">{error}</p>}
        {spaceBanner && spaceBanner.channelId === activeId && <div className="space-banner" role="status">
          <span><b>{spaceBanner.title}</b> presented to this conversation</span>
          <div className="actions"><button className="primary" onClick={() => openSpace(spaceBanner)}>View Space</button>
            <button onClick={() => setSpaceBanner(null)}>Dismiss</button></div>
        </div>}
        {view === "spaces" && activeId && <SpacesPanel key={activeId} channelId={activeId} target={spaceTarget} revision={spaceRevision}
          select={setSpaceTarget} get={get} post={sendPost} drafts={spaceDrafts.get(activeId)}
          saving={spaceSaves.has(JSON.stringify([activeId, spaceTarget?.id ?? null]))}
          saveDraft={async (draft, path, body) => {
            const key = JSON.stringify([activeId, draft.target?.id ?? null]);
            if (spaceRequests.current.has(key)) return null;
            spaceRequests.current.add(key);
            setSpaceSaves(new Set(spaceRequests.current));
            try { return await sendPost(path, body); }
            finally {
              spaceRequests.current.delete(key);
              setSpaceSaves(new Set(spaceRequests.current));
            }
          }}
          changeDraft={(id, next, expected) => setSpaceDrafts((current) => {
            const channelDrafts = current.get(activeId);
            if (expected && channelDrafts?.get(id) !== expected) return current;
            const items = new Map(channelDrafts);
            if (next) items.set(id, next); else items.delete(id);
            const updated = new Map(current);
            if (items.size) updated.set(activeId, items); else updated.delete(activeId);
            return updated;
          })} />}
        {view === "approvals" && <ApprovalQueue approvals={approvals} nameOf={nameOf} decide={decideApproval} />}
        {view === "agent" && <div className="panel"><div className="settings-band"><h2>My Bot</h2></div>
          {!DEMO && <AgentControls admin={user.role === "admin"} channels={channels} get={get} post={sendPost} />}
        </div>}
        {(view === "tasks" || view === "linked-tasks") && <div className="panel settings-band">
          <h3>{view === "tasks" ? "Workspace tasks" : "Linked tasks"}</h3>
          {visibleTasks.map((tk) => (
            <div key={tk.id} className="task">
              <input type="checkbox" checked={tk.status === "done"} aria-label={`Complete ${tk.title}`}
                onChange={(e) => act(() => patchTask(tk, { status: e.target.checked ? "done" : "open" }))} />
              <span style={{ flex: 1, textDecoration: tk.status === "done" ? "line-through" : "none" }}>
                {tk.title}{tk.checklist.length ? ` (${tk.checklist.filter((c) => c.done).length}/${tk.checklist.length})` : ""}
                {tk.dueAt ? ` · due ${new Date(tk.dueAt).toLocaleDateString()}` : ""}</span>
              {view === "tasks" && <span className="meta">{tk.channelId ? channels.find((c) => c.id === tk.channelId)?.name ?? "Conversation" : "Unlinked"}</span>}
              <span className="meta">{tk.status}</span>
            </div>))}
          {taskFeed.page.nextCursor && <button disabled={taskFeed.loading} onClick={() => act(taskFeed.loadMore)}>Load more tasks</button>}
          {(view === "tasks" || activeId) && <form className="fields" onSubmit={(e) => { e.preventDefault(); act(createTask); }}>
            <label>New task<input value={taskDraft?.text ?? ""} maxLength={280} onChange={(e) => {
              const text = e.target.value;
              setTaskDrafts((current) => {
                const next = new Map(current);
                if (text) next.set(taskChannelId, { text }); else next.delete(taskChannelId);
                return next;
              });
            }} required /></label>
            <div><button className="primary" disabled={addingTasks.has(taskChannelId)}>Add task</button></div>
          </form>}
        </div>}
        {presentBanner && <div className="card banner" role="alert">
          <span><b>{presentBanner.name}</b> presented to this channel</span>
          <span style={{ display: "flex", gap: 8 }}>
            <button className="primary" onClick={() => act(() => openDoc(presentBanner))}>View</button>
            <button onClick={() => setPresentBanner(null)}>Dismiss</button>
          </span></div>}
        {view === "docs" && <div className="panel settings-band"><h3>Documents</h3>
          {docs.filter((d) => d.channelId === activeId).map((d) => (
            <div key={d.id} className="task"><span style={{ flex: 1 }}>{d.name} <span className="meta">{d.kind} · {d.size}B</span></span>
              <button onClick={() => act(() => openDoc(d))}>View</button>
              <button onClick={() => act(() => presentDoc(d, "channel"))}>Present</button></div>))}
          {activeId && <div className="fields"><label>Upload document
            <input type="file" accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.md,.txt,.csv"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) act(() => uploadDoc(f)); e.target.value = ""; }} />
          </label></div>}
        </div>}
        {view === "search" && <div className="panel settings-band">
          <h3>Search</h3>
          <form className="fields" onSubmit={(e) => { e.preventDefault(); act(search); }}>
            <label>Search messages<input type="search" value={query} onChange={(e) => setQuery(e.target.value)} required /></label>
            <div><button className="primary">Search</button></div>
          </form>
          {results?.length === 0 && <p>No matching messages.</p>}
          {results?.map((m) => <div className="task" key={m.id}>
            <span className="results">{m.authorName}: {m.body}</span>
            <button onClick={() => act(async () => {
              openChannel(m.channelId); activeRef.current = m.channelId; await openThread(m);
            })}>Open thread</button>
          </div>)}
        </div>}
        {view === "members" && <div className="panel settings-band">
          <h3>Channel members</h3>
          {members.map((m) => <div className="task" key={m.id}><span>{m.name}</span><span>{m.role}</span></div>)}
          {active && active.kind !== "dm" && active.myRole !== "member" && <form className="fields"
            onSubmit={(e) => { e.preventDefault(); act(addMember); }}>
            <label>New member<select value={memberId} onChange={(e) => setMemberId(e.target.value)} required>
              <option value="">Select a member</option>
              {users.filter((u) => !u.id.startsWith("ext:") && !members.some((m) => m.id === u.id))
                .map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select></label>
            <label>Role<select value={memberRole} onChange={(e) => setMemberRole(e.target.value === "admin" ? "admin" : "member")}>
              <option value="member">Member</option><option value="admin">Admin</option>
            </select></label>
            <div><button className="primary" disabled={!memberId}>Add member</button></div>
          </form>}
        </div>}
        {view === "chat" && <>
        <div className="msgs" aria-label="Messages" ref={chatList} onScroll={(e) => {
          stickToBottom.current = nearBottom(e.currentTarget);
          markVisibleMessages();
        }}>
          {nextBefore && <button className="archive" onClick={() => act(loadOlder)}>Load older messages</button>}
          {messages.filter((m) => m.channelId === activeId && (!m.parentId || !messageIds.has(m.parentId))).map((m) => msgView(m))}
        </div>
        <div className="composer">
          <textarea aria-label="Message" placeholder={active ? `Message ${active.name ?? "DM"}` : "Select a channel"} value={draft} disabled={!active}
            onChange={(e) => { if (activeId) updateDraft(conversationKey(activeId), e.target.value); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); act(send); } }} />
          <button className="icon primary" title="Send" aria-label="Send" disabled={!active || !draft.trim()} onClick={() => act(send)}><Send size={17} /></button>
        </div>
        </>}
      </main>
      {contextTab && <aside className="thread" aria-label="Conversation panel">
        <div className="head"><h2>Conversation panel</h2><button className="icon" title={contextTab === "thread" ? "Close thread" : "Close panel"}
          aria-label={contextTab === "thread" ? "Close thread" : "Close panel"} onClick={closeThread}><X size={17} /></button></div>
        <nav className="context-tabs" aria-label="Conversation panel views">
          {([["thread", "Thread"], ["context", "Context"], ["bot", "Personal Bot"]] as const).map(([id, label]) =>
            <button key={id} aria-pressed={contextTab === id} onClick={() => openContext(id)}>{label}</button>)}
        </nav>
        {contextTab === "thread" && <><div className="msgs" aria-label="Thread messages" ref={threadList} onScroll={(e) => {
          stickToThreadBottom.current = nearBottom(e.currentTarget);
          markVisibleMessages();
        }}>
          <h3>Thread</h3>
          {threadRoot ? <>{msgView(threadRoot, true)}{threadReplies.map((m) => msgView(m, true))}</> : <p className="topic">No thread selected.</p>}
        </div>
        {threadRoot && <div className="composer">
          <textarea aria-label="Reply in thread" placeholder="Reply in thread…" value={threadDraft}
            onChange={(e) => updateDraft(conversationKey(threadRoot.channelId, threadRoot.id), e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); act(() => send(threadRoot.id)); } }} />
          <button className="icon primary" title="Reply" aria-label="Reply" disabled={!threadDraft.trim()} onClick={() => act(() => send(threadRoot.id))}><Send size={17} /></button>
        </div>}</>}
        {contextTab === "context" && <div className="panel">
          <section className="settings-band"><h3>{channelName}</h3>{active?.topic && <p className="topic">{active.topic}</p>}
            <button onClick={() => changeView("members")}><Users size={15} /> {members.length} members</button>
          </section>
          <section className="settings-band"><h3>Documents</h3>
            {docs.filter((doc) => doc.channelId === activeId).slice(0, 5).map((doc) =>
              <button key={doc.id} className="chan" onClick={() => act(() => openDoc(doc))}><span className="channel-label"><FileText size={15} />{doc.name}</span></button>)}
            <button onClick={() => changeView("docs")}>Document library</button>
          </section>
          <section className="settings-band"><h3>Linked tasks</h3>
            {channelTasks.slice(0, 5).map((task) => <div className="task" key={task.id}>{task.title}<span className="topic">{task.status}</span></div>)}
            <button onClick={() => changeView("linked-tasks")}>View linked tasks</button>
          </section>
        </div>}
        {contextTab === "bot" && <section className="settings-band">
          <h3>{nameOf(`bot:${user.id}`)}</h3>
          <div className="actions">
            {!DEMO && <button className="primary" onClick={() => act(() => openDm({ id: `bot:${user.id}`, name: nameOf(`bot:${user.id}`), role: "member" }))}>Message bot</button>}
            <button onClick={() => changeView("agent")}>Bot settings</button>
          </div>
        </section>}
      </aside>}
      {stageDoc && <aside className="stage" aria-label="Document stage">
        <div className="head"><div><h2>{stageDoc.name}</h2>
          <div className="topic">{stageDoc.kind} · {stageDoc.size} bytes · sha256 {stageDoc.sha256.slice(0, 12)}…</div></div>
          <button className="icon" title="Close document" aria-label="Close document" onClick={closeDoc}><X size={17} /></button></div>
        <div className="view">
          {stageDoc.kind === "pdf" && stageDoc.url && <iframe title={stageDoc.name} src={stageDoc.url} sandbox="" />}
          {stageDoc.kind === "image" && stageDoc.url && <img alt={stageDoc.name} src={stageDoc.url} />}
          {stageDoc.kind === "csv" && <table><tbody>{stageText.split("\n").filter(Boolean).slice(0, 200).map((row, i) => (
            <tr key={i}>{row.split(",").map((cell, j) => i === 0 ? <th key={j}>{cell}</th> : <td key={j}>{cell}</td>)}</tr>))}</tbody></table>}
          {(stageDoc.kind === "markdown" || stageDoc.kind === "text") && <pre>{stageText}</pre>}
        </div>
        <div className="stage-footer">
          <button className="primary" onClick={() => act(() => presentDoc(stageDoc, "channel"))}>Present to channel</button>
          {stageDoc.url && <a href={stageDoc.url} target="_blank" rel="noreferrer">Open signed link</a>}
        </div>
      </aside>}
    </div>
    <nav className="bottomnav" aria-label="Mobile workspace views">
      <button aria-pressed={sidebar} className={sidebar ? "active" : ""} onClick={() => {
        setSidebar((open) => !open); closeThread(); closeDoc();
      }}>Channels</button>
      {views.map((item) => tab(item, true))}
    </nav>
  </>);
}

createRoot(document.getElementById("root")!).render(<App />);
