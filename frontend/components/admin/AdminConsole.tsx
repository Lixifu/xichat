"use client";

import {
  Activity, Archive, Ban, Bot, CheckCircle2, ChevronLeft, ChevronRight, CircleUserRound, File, Flag, KeyRound,
  Eye, EyeOff, Images, LayoutDashboard, LockKeyhole, LogOut, MessageSquareText,
  RefreshCw, Search, Settings2, Shield, ShieldAlert, ShieldCheck, Star, Trash2,
  UserMinus, UserPlus, Users, UsersRound, X,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { AdminAiView } from "./AdminAiView";
import { GroupAiAdminCard } from "./GroupAiAdminCard";

type Admin = {
  id: number;
  username: string;
  role: "admin" | "super_admin";
  mustChangePassword?: boolean;
  permissions: AdminPermission[];
};

type AdminPermission = "dashboard" | "users" | "groups" | "messages" | "moments" | "reports" | "files" | "ai" | "audit";

type ManagedAdmin = {
  id: number;
  username: string;
  avatarUrl: string;
  role: "admin" | "super_admin";
  status: "active" | "suspended";
  permissions: AdminPermission[];
  createdAt: string;
  lastLoginAt?: string;
};

type Dashboard = {
  usersTotal: number;
  usersToday: number;
  usersOnline: number;
  usersSuspended: number;
  usersRestricted: number;
  groupsTotal: number;
  messagesToday: number;
  activeConversationsToday: number;
};

type AdminUser = {
  id: number;
  username: string;
  avatarUrl: string;
  backgroundUrl: string;
  bio: string;
  role: "user" | "admin" | "super_admin";
  status: "active" | "suspended";
  mustChangePassword: boolean;
  interactionRestricted: boolean;
  createdAt: string;
  lastLoginAt?: string;
  online: boolean;
};

type UserDetail = {
  user: AdminUser;
  conversations: Array<{ id: number; type: string; name: string; role: string; createdAt: string }>;
  friends: Array<{ id: number; username: string; status: string }>;
  devices: Array<{ id: number; userAgent: string; ipAddress: string; createdAt: string; lastUsedAt: string; expiresAt: string }>;
  messageStats: { total: number; last7Days: number };
};

type AdminGroup = {
  id: number;
  type: "direct" | "group";
  name: string;
  avatarUrl: string;
  ownerId?: number;
  memberCount: number;
  mandatory: boolean;
  deletedAt?: string;
  deletedBy?: number;
  createdAt: string;
};

type GroupDetail = {
  group: AdminGroup & { backgroundUrl: string; description: string };
  members: Array<{
    id: number;
    username: string;
    avatarUrl: string;
    role: string;
    memberType?: "user" | "ai";
    joinedAt: string;
  }>;
  messageStats: { total: number; today: number };
};

type AuditLog = {
  id: number;
  adminId?: number;
  adminName: string;
  action: string;
  targetType: string;
  targetId?: number;
  details: Record<string, unknown>;
  ipAddress: string;
  createdAt: string;
};

type AdminMoment = {
  id: number;
  author: { id: number; username: string; avatarUrl: string };
  content: string;
  imageUrls: string[];
  status: "visible" | "hidden";
  moderationReason: string;
  moderatedAt?: string;
  moderatedBy?: number;
  createdAt: string;
  updatedAt: string;
  likeCount: number;
  commentCount: number;
};

type AdminMessage = {
  id: number;
  conversationId: number;
  conversationType: string;
  conversationName: string;
  sender: { id: number; username: string; avatarUrl: string; type?: "user" | "ai" };
  contentLength: number;
  messageType: string;
  createdAt: string;
  recalledAt?: string;
  recalledBy?: number;
  recallerName?: string;
  deletedAt?: string;
  deletedBy?: number;
  deleterName?: string;
  deleteReason?: string;
};

type AdminMessageDetail = AdminMessage & {
  content: string;
  metadata: Record<string, unknown>;
};

type AdminReport = {
  id: number;
  reporter: { id?: number; username: string };
  targetType: "message" | "moment" | "user" | "conversation";
  targetId: number;
  reason: string;
  targetSnapshot: Record<string, unknown>;
  status: "pending" | "reviewing" | "resolved" | "rejected";
  handler?: { id?: number; username?: string };
  resolution: string;
  createdAt: string;
  updatedAt: string;
  handledAt?: string;
};

type AdminFile = {
  key: string;
  url: string;
  size: number;
  etag: string;
  lastModified: string;
};

type Tab = "dashboard" | "users" | "groups" | "messages" | "moments" | "reports" | "files" | "ai" | "audit" | "admins";
type Paged<T, K extends string> = { page: number; pageSize: number; total: number } & Record<K, T[]>;

const ALL_ADMIN_PERMISSIONS: AdminPermission[] = ["dashboard", "users", "groups", "messages", "moments", "reports", "files", "ai", "audit"];
const ADMIN_PERMISSION_LABELS: Record<AdminPermission, string> = {
  dashboard: "运营概览",
  users: "用户管理",
  groups: "群聊管理",
  messages: "消息管理",
  moments: "动态管理",
  reports: "举报处理",
  files: "文件管理",
  ai: "AI 服务",
  audit: "审计日志",
};

const formatDate = (value?: string) => value ? new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
}).format(new Date(value)) : "—";

function promptAuditReason(action: string) {
  const reason = window.prompt(`${action}\n请输入操作原因（必填，3–500 个字符）：`);
  if (reason === null) return null;
  const normalized = reason.trim();
  if (Array.from(normalized).length < 3 || Array.from(normalized).length > 500) {
    window.alert("操作原因必须为 3–500 个字符");
    return null;
  }
  return normalized;
}

function Pager({ page, pageSize, total, onChange }: { page: number; pageSize: number; total: number; onChange: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className="admin-pager"><span>共 {total} 条 · 第 {page}/{pages} 页</span><button disabled={page <= 1} onClick={() => onChange(page - 1)}><ChevronLeft /></button><button disabled={page >= pages} onClick={() => onChange(page + 1)}><ChevronRight /></button></div>;
}

function AdminLogin({ onLogin }: { onLogin: (token: string, admin: Admin) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true); setError("");
    try {
      const result = await api<{ accessToken: string; admin: Admin }>("/admin/auth/login", {
        method: "POST", body: JSON.stringify({ username, password }),
      });
      onLogin(result.accessToken, result.admin);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "登录失败");
    } finally { setLoading(false); }
  }
  return <main className="admin-auth-page"><section className="admin-auth-card"><span className="admin-brand"><Shield /> XiChat Admin</span><h1>后台管理中心</h1><p>仅授权管理员可以进入</p><form onSubmit={submit}><label>管理员账号<input autoComplete="username" required value={username} onChange={(event) => setUsername(event.target.value)} /></label><label>密码<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>{error && <div className="admin-error">{error}</div>}<button disabled={loading}>{loading ? "正在验证…" : "登录管理后台"}</button></form></section></main>;
}

function PasswordPanel({ token, required, onDone, onClose }: { token: string; required: boolean; onDone: () => void; onClose: () => void }) {
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setError("");
    if (newPassword !== confirmPassword) return setError("两次输入的新密码不一致");
    try {
      await api("/admin/auth/password", { method: "POST", body: JSON.stringify({ oldPassword, newPassword, confirmPassword }) }, token);
      onDone();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "修改密码失败"); }
  }
  return <div className="admin-modal-backdrop"><form className="admin-modal admin-password-panel" onSubmit={submit}><header><div><span>账户安全</span><h2>{required ? "首次登录必须修改密码" : "修改管理员密码"}</h2></div>{!required && <button type="button" onClick={onClose}><X /></button>}</header><p>设置不少于 8 个字符的新密码，修改后其他登录设备会失效。</p><label>旧密码<input type="password" required value={oldPassword} onChange={(event) => setOldPassword(event.target.value)} /></label><label>新密码<input type="password" required minLength={8} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></label><label>确认新密码<input type="password" required minLength={8} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} /></label>{error && <div className="admin-error">{error}</div>}<button className="admin-primary"><KeyRound />确认修改</button></form></div>;
}

export function AdminConsole() {
  const [token, setToken] = useState(() => typeof window === "undefined" ? "" : sessionStorage.getItem("xichat_admin_token") || "");
  const [admin, setAdmin] = useState<Admin | null>(() => {
    if (typeof window === "undefined") return null;
    try { return JSON.parse(sessionStorage.getItem("xichat_admin_user") || "null"); } catch { return null; }
  });
  const [tab, setTab] = useState<Tab>("dashboard");
  const [notice, setNotice] = useState("");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [restoringSession, setRestoringSession] = useState(true);

  function login(nextToken: string, nextAdmin: Admin) {
    const normalizedAdmin = {
      ...nextAdmin,
      permissions: nextAdmin.role === "super_admin"
        ? ALL_ADMIN_PERMISSIONS
        : Array.isArray(nextAdmin.permissions) ? nextAdmin.permissions : ALL_ADMIN_PERMISSIONS,
    };
    sessionStorage.setItem("xichat_admin_token", nextToken);
    sessionStorage.setItem("xichat_admin_user", JSON.stringify(normalizedAdmin));
    setToken(nextToken); setAdmin(normalizedAdmin);
  }
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    async function refreshSession() {
      try {
        const result = await api<{ accessToken: string; admin: Admin }>("/admin/auth/refresh", {
          method: "POST",
        });
        if (!cancelled) login(result.accessToken, result.admin);
      } catch {
        if (!cancelled) {
          sessionStorage.removeItem("xichat_admin_token");
          sessionStorage.removeItem("xichat_admin_user");
          setToken(""); setAdmin(null);
        }
      } finally {
        if (!cancelled) setRestoringSession(false);
      }
    }
    try {
      const encodedClaims = token ? token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/") : "";
      const claims = encodedClaims
        ? JSON.parse(atob(encodedClaims + "=".repeat((4 - encodedClaims.length % 4) % 4)))
        : null;
      const remainingMs = claims?.exp ? claims.exp * 1000 - Date.now() : 0;
      if (remainingMs > 90_000) {
        setRestoringSession(false);
        timer = window.setTimeout(() => void refreshSession(), Math.max(1_000, remainingMs - 60_000));
      } else {
        void refreshSession();
      }
    } catch {
      void refreshSession();
    }
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [token]);

  async function logout() {
    try { await api("/admin/auth/logout", { method: "POST" }, token); } catch {}
    sessionStorage.removeItem("xichat_admin_token"); sessionStorage.removeItem("xichat_admin_user");
    setToken(""); setAdmin(null);
  }
  function showNotice(message: string) { setNotice(message); window.setTimeout(() => setNotice(""), 3000); }
  if (restoringSession) return <main className="admin-auth-page"><div className="admin-loading-block">正在恢复管理员会话…</div></main>;
  if (!token || !admin) return <AdminLogin onLogin={login} />;

  const permissions = admin.role === "super_admin"
    ? ALL_ADMIN_PERMISSIONS
    : Array.isArray(admin.permissions) ? admin.permissions : ALL_ADMIN_PERMISSIONS;
  const can = (permission: AdminPermission) => permissions.includes(permission);
  const permittedTabs = ALL_ADMIN_PERMISSIONS.filter(can);
  const effectiveTab: Tab = tab === "admins" && admin.role === "super_admin"
    ? tab
    : tab !== "admins" && can(tab) ? tab : permittedTabs[0] || "dashboard";

  return <main className="admin-shell">
    {notice && <div className="admin-toast">{notice}</div>}
    <aside className="admin-sidebar"><div className="admin-sidebar-brand"><Shield /><span><b>XiChat</b><small>ADMIN CONSOLE</small></span></div><nav>
      {can("dashboard") && <button className={effectiveTab === "dashboard" ? "active" : ""} onClick={() => setTab("dashboard")}><LayoutDashboard />概览</button>}
      {can("users") && <button className={effectiveTab === "users" ? "active" : ""} onClick={() => setTab("users")}><Users />用户管理</button>}
      {can("groups") && <button className={effectiveTab === "groups" ? "active" : ""} onClick={() => setTab("groups")}><UsersRound />群聊管理</button>}
      {can("messages") && <button className={effectiveTab === "messages" ? "active" : ""} onClick={() => setTab("messages")}><MessageSquareText />消息管理</button>}
      {can("moments") && <button className={effectiveTab === "moments" ? "active" : ""} onClick={() => setTab("moments")}><Images />动态管理</button>}
      {can("reports") && <button className={effectiveTab === "reports" ? "active" : ""} onClick={() => setTab("reports")}><Flag />举报处理</button>}
      {can("files") && <button className={effectiveTab === "files" ? "active" : ""} onClick={() => setTab("files")}><File />文件管理</button>}
      {can("ai") && <button className={effectiveTab === "ai" ? "active" : ""} onClick={() => setTab("ai")}><Bot />AI 服务</button>}
      {can("audit") && <button className={effectiveTab === "audit" ? "active" : ""} onClick={() => setTab("audit")}><Activity />审计日志</button>}
      {admin.role === "super_admin" && <button className={effectiveTab === "admins" ? "active" : ""} onClick={() => setTab("admins")}><ShieldCheck />管理员管理</button>}
    </nav><div className="admin-account"><span><CircleUserRound /><span><b>{admin.username}</b><small>{admin.role}</small></span></span><button onClick={() => setPasswordOpen(true)} title="修改密码"><KeyRound /></button><button onClick={() => void logout()} title="退出"><LogOut /></button></div></aside>
    <section className="admin-main">
      {!permittedTabs.length && admin.role !== "super_admin" && <div className="admin-loading-block">当前账号没有后台模块权限，请联系超级管理员。</div>}
      {effectiveTab === "dashboard" && can("dashboard") && <DashboardView token={token} />}
      {effectiveTab === "users" && can("users") && <UsersView token={token} admin={admin} onNotice={showNotice} />}
      {effectiveTab === "groups" && can("groups") && (
        <GroupsView
          token={token}
          onNotice={showNotice}
          canConfigureAi={can("ai")}
        />
      )}
      {effectiveTab === "messages" && can("messages") && <MessagesView token={token} onNotice={showNotice} />}
      {effectiveTab === "moments" && can("moments") && <MomentsView token={token} onNotice={showNotice} />}
      {effectiveTab === "reports" && can("reports") && <ReportsView token={token} onNotice={showNotice} />}
      {effectiveTab === "files" && can("files") && <FilesView token={token} onNotice={showNotice} />}
      {effectiveTab === "ai" && can("ai") && <AdminAiView token={token} onNotice={showNotice} />}
      {effectiveTab === "audit" && can("audit") && <AuditView token={token} admin={admin} onNotice={showNotice} />}
      {effectiveTab === "admins" && admin.role === "super_admin" && <AdminsView token={token} currentAdminId={admin.id} onNotice={showNotice} />}
    </section>
    {(passwordOpen || admin.mustChangePassword) && <PasswordPanel token={token} required={!!admin.mustChangePassword} onClose={() => setPasswordOpen(false)} onDone={() => { const next = { ...admin, mustChangePassword: false }; login(token, next); setPasswordOpen(false); showNotice("管理员密码已修改"); }} />}
  </main>;
}

function DashboardView({ token }: { token: string }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const load = useCallback(() => { void api<Dashboard>("/admin/dashboard", {}, token).then(setData); }, [token]);
  useEffect(load, [load]);
  const cards = data ? [
    ["用户总数", data.usersTotal, `今日新增 ${data.usersToday}`, Users],
    ["当前在线", data.usersOnline, "WebSocket 在线用户", Activity],
    ["群聊数量", data.groupsTotal, "群组会话", UsersRound],
    ["今日消息", data.messagesToday, `活跃会话 ${data.activeConversationsToday}`, MessageSquareText],
    ["封禁用户", data.usersSuspended, "无法登录或连接", Ban],
    ["限制用户", data.usersRestricted, "隔离搜索、添加与特殊群聊", ShieldAlert],
  ] as const : [];
  return <><header className="admin-page-heading"><div><span>Dashboard</span><h1>运营概览</h1><p>当前社区与实时服务的关键指标</p></div><button onClick={load}><RefreshCw />刷新</button></header>{!data ? <div className="admin-loading-block">正在统计数据…</div> : <div className="admin-metric-grid">{cards.map(([label, value, hint, Icon]) => <article key={label}><span><Icon /></span><div><small>{label}</small><strong>{value}</strong><p>{hint}</p></div></article>)}</div>}</>;
}

function AdminPermissionEditor({
  admin, currentAdminId, onSave, onRemove,
}: {
  admin: ManagedAdmin;
  currentAdminId: number;
  onSave: (admin: ManagedAdmin, permissions: AdminPermission[]) => Promise<void>;
  onRemove: (admin: ManagedAdmin) => Promise<void>;
}) {
  const [permissions, setPermissions] = useState<AdminPermission[]>(admin.permissions);
  useEffect(() => setPermissions(admin.permissions), [admin.permissions]);
  const isSuper = admin.role === "super_admin";
  function toggle(permission: AdminPermission) {
    setPermissions((current) => current.includes(permission)
      ? current.filter((entry) => entry !== permission)
      : [...current, permission]);
  }
  return <article className="admin-manager-card">
    <header>
      <span className="admin-manager-avatar">{admin.username.slice(0, 1).toUpperCase()}{admin.avatarUrl && <img src={admin.avatarUrl} alt="" onError={(event) => { event.currentTarget.style.display = "none"; }} />}</span>
      <div><b>{admin.username}</b><small>ID {admin.id} · {isSuper ? "超级管理员" : "普通管理员"}</small></div>
      <i className={admin.status === "active" ? "is-active" : ""}>{admin.status === "active" ? "正常" : "已封禁"}</i>
    </header>
    {isSuper ? <div className="admin-super-note"><ShieldCheck />超级管理员始终拥有全部权限，不能在此处限制或移除。</div> : <>
      <div className="admin-permission-grid">
        {ALL_ADMIN_PERMISSIONS.map((permission) => <label key={permission}>
          <input type="checkbox" checked={permissions.includes(permission)} onChange={() => toggle(permission)} />
          <span>{ADMIN_PERMISSION_LABELS[permission]}</span>
        </label>)}
      </div>
      <footer>
        <span>最后登录：{formatDate(admin.lastLoginAt)}</span>
        <button disabled={admin.id === currentAdminId} onClick={() => void onSave(admin, permissions)}><Settings2 />保存权限</button>
        <button className="admin-danger-ghost" disabled={admin.id === currentAdminId} onClick={() => void onRemove(admin)}><UserMinus />移除管理员</button>
      </footer>
    </>}
  </article>;
}

function AdminsView({
  token, currentAdminId, onNotice,
}: {
  token: string;
  currentAdminId: number;
  onNotice: (message: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<ManagedAdmin, "admins">>({ admins: [], page: 1, pageSize: 20, total: 0 });
  const [candidateQuery, setCandidateQuery] = useState("");
  const [candidates, setCandidates] = useState<AdminUser[]>([]);
  const load = useCallback(async () => {
    const params = new URLSearchParams({ q: query, page: String(page), pageSize: "20" });
    setData(await api<Paged<ManagedAdmin, "admins">>(`/admin/admins?${params}`, {}, token));
  }, [page, query, token]);
  useEffect(() => { void load(); }, [load]);

  async function searchCandidates() {
    const normalized = candidateQuery.trim();
    if (!normalized) return setCandidates([]);
    const params = new URLSearchParams({
      q: normalized, role: "user", status: "active", page: "1", pageSize: "8",
    });
    const result = await api<Paged<AdminUser, "users">>(`/admin/users?${params}`, {}, token);
    setCandidates(result.users);
  }
  async function promote(user: AdminUser) {
    const reason = window.prompt(`请输入将“${user.username}”设置为管理员的原因（必填）`);
    if (!reason) return;
    await api(`/admin/admins/${user.id}`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }, token);
    setCandidates((current) => current.filter((candidate) => candidate.id !== user.id));
    onNotice(`${user.username} 已设置为管理员`);
    await load();
  }
  async function savePermissions(target: ManagedAdmin, permissions: AdminPermission[]) {
    const reason = window.prompt(`请输入修改“${target.username}”权限的原因（必填）`);
    if (!reason) return;
    await api(`/admin/admins/${target.id}/permissions`, {
      method: "PATCH",
      body: JSON.stringify({ permissions, reason }),
    }, token);
    onNotice(`${target.username} 的权限已更新，原后台刷新会话已吊销`);
    await load();
  }
  async function removeAdmin(target: ManagedAdmin) {
    if (!window.confirm(`确定移除管理员“${target.username}”吗？账号及聊天数据会保留，并降级为普通用户。`)) return;
    const reason = window.prompt("请输入移除管理员的原因（必填）");
    if (!reason) return;
    await api(`/admin/admins/${target.id}`, {
      method: "DELETE",
      body: JSON.stringify({ reason }),
    }, token);
    onNotice(`${target.username} 已移除管理员权限`);
    await load();
  }

  return <><header className="admin-page-heading"><div><span>Administrators</span><h1>管理员管理</h1><p>仅超级管理员可见；设置管理员、限制模块权限或安全移除管理员身份。</p></div><button onClick={() => void load()}><RefreshCw />刷新</button></header>
    <section className="admin-promote-panel">
      <div><ShieldCheck /><span><b>设置新管理员</b><small>从现有正常用户中选择，默认授予全部后台模块权限。</small></span></div>
      <form onSubmit={(event) => { event.preventDefault(); void searchCandidates(); }}><Search /><input value={candidateQuery} onChange={(event) => setCandidateQuery(event.target.value)} placeholder="搜索用户名或用户 ID" /><button>查找用户</button></form>
      {!!candidates.length && <div className="admin-candidate-list">{candidates.map((user) => <div key={user.id}><span className="admin-manager-avatar">{user.username.slice(0, 1).toUpperCase()}{user.avatarUrl && <img src={user.avatarUrl} alt="" onError={(event) => { event.currentTarget.style.display = "none"; }} />}</span><span><b>{user.username}</b><small>ID {user.id}</small></span><button onClick={() => void promote(user)}><UserPlus />设为管理员</button></div>)}</div>}
    </section>
    <div className="admin-manager-toolbar"><div className="admin-search"><Search /><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="搜索管理员用户名或 ID" /></div><span>共 {data.total} 位管理员</span></div>
    <section className="admin-manager-list">
      {data.admins.map((item) => <AdminPermissionEditor key={item.id} admin={item} currentAdminId={currentAdminId} onSave={savePermissions} onRemove={removeAdmin} />)}
      {!data.admins.length && <div className="admin-loading-block">没有找到管理员</div>}
    </section>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
  </>;
}

function UsersView({ token, admin, onNotice }: { token: string; admin: Admin; onNotice: (message: string) => void }) {
  const [filters, setFilters] = useState({ q: "", status: "", role: "", restricted: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AdminUser, "users">>({ users: [], page: 1, pageSize: 20, total: 0 });
  const [selected, setSelected] = useState<UserDetail | null>(null);
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AdminUser, "users">>(`/admin/users?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);
  async function openDetail(id: number) { setTemporaryPassword(""); setSelected(await api<UserDetail>(`/admin/users/${id}`, {}, token)); }
  async function setStatus(user: AdminUser) {
    const status = user.status === "active" ? "suspended" : "active";
    if (status === "suspended" && !window.confirm(`确认封禁 ${user.username}？该用户会被强制下线。`)) return;
    const reason = promptAuditReason(status === "suspended" ? `封禁 ${user.username}` : `解封 ${user.username}`);
    if (!reason) return;
    await api(`/admin/users/${user.id}/status`, { method: "PATCH", body: JSON.stringify({ status, reason }) }, token);
    onNotice(status === "suspended" ? "用户已封禁并强制下线" : "用户已解封"); await load(); await openDetail(user.id);
  }
  async function setRestriction(user: AdminUser) {
    const restricted = !user.interactionRestricted;
    await api(`/admin/users/${user.id}/restriction`, { method: "PATCH", body: JSON.stringify({ restricted }) }, token);
    onNotice(restricted ? "已隔离该账号，并移出所有特殊群聊" : "已解除隔离并重新加入特殊群聊"); await load(); await openDetail(user.id);
  }
  async function resetPassword(user: AdminUser) {
    if (!window.confirm(`确认重置 ${user.username} 的密码？其所有设备会被强制下线。`)) return;
    const reason = promptAuditReason(`重置 ${user.username} 的密码`);
    if (!reason) return;
    const result = await api<{ temporaryPassword: string }>(`/admin/users/${user.id}/reset-password`, {
      method: "POST", body: JSON.stringify({ reason }),
    }, token);
    setTemporaryPassword(result.temporaryPassword); onNotice("已生成临时密码，请安全交给用户"); await openDetail(user.id); setTemporaryPassword(result.temporaryPassword);
  }
  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    const form = new FormData(event.currentTarget);
    await api(`/admin/users/${selected.user.id}`, { method: "PATCH", body: JSON.stringify({
      username: form.get("username"), bio: form.get("bio"), avatarUrl: selected.user.avatarUrl, backgroundUrl: selected.user.backgroundUrl,
    }) }, token);
    onNotice("用户资料已修正"); await load(); await openDetail(selected.user.id);
  }
  return <><header className="admin-page-heading"><div><span>User Management</span><h1>用户管理</h1><p>搜索、筛选用户并处理账号风险</p></div></header><div className="admin-filter-bar"><label className="admin-search"><Search /><input placeholder="用户名 / ID / 状态" value={filters.q} onChange={(event) => { setPage(1); setFilters({ ...filters, q: event.target.value }); }} /></label><select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">全部状态</option><option value="active">正常</option><option value="suspended">已封禁</option></select><select value={filters.role} onChange={(event) => setFilters({ ...filters, role: event.target.value })}><option value="">全部角色</option><option value="user">用户</option><option value="admin">管理员</option><option value="super_admin">超级管理员</option></select><select value={filters.restricted} onChange={(event) => setFilters({ ...filters, restricted: event.target.value })}><option value="">全部限制状态</option><option value="true">仅限制用户</option><option value="false">仅非限制用户</option></select><input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} /><input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} /></div><div className="admin-table-wrap"><table><thead><tr><th>用户</th><th>角色</th><th>状态</th><th>限制</th><th>注册时间</th><th>最近登录</th></tr></thead><tbody>{data.users.map((user) => <tr key={user.id} onClick={() => void openDetail(user.id)}><td><b>{user.username}</b><small>#{user.id} {user.online && "· 在线"}</small></td><td>{user.role}</td><td><span className={`admin-status ${user.status}`}>{user.status === "active" ? "正常" : "封禁"}</span></td><td>{user.interactionRestricted ? "已限制" : "—"}</td><td>{formatDate(user.createdAt)}</td><td>{formatDate(user.lastLoginAt)}</td></tr>)}</tbody></table></div><Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
    {selected && <div className="admin-modal-backdrop" onMouseDown={() => setSelected(null)}><section className="admin-modal admin-detail-modal" onMouseDown={(event) => event.stopPropagation()}><header><div><span>USER #{selected.user.id}</span><h2>{selected.user.username}</h2></div><button onClick={() => setSelected(null)}><X /></button></header><div className="admin-detail-scroll"><div className="admin-user-state"><span className={`admin-status ${selected.user.status}`}>{selected.user.status === "active" ? "正常" : "已封禁"}</span>{selected.user.interactionRestricted && <span className="admin-status restricted">隔离账号</span>}<span>{selected.user.role}</span></div><form className="admin-edit-form" onSubmit={saveProfile}><label>用户名<input name="username" defaultValue={selected.user.username} /></label><label>简介<textarea name="bio" defaultValue={selected.user.bio} /></label><button className="admin-primary">保存资料修正</button></form><div className="admin-action-row"><button className={selected.user.status === "active" ? "danger" : ""} disabled={selected.user.id === admin.id || (admin.role !== "super_admin" && selected.user.role !== "user")} onClick={() => void setStatus(selected.user)}>{selected.user.status === "active" ? <Ban /> : <CheckCircle2 />}{selected.user.status === "active" ? "封禁并下线" : "解除封禁"}</button><button disabled={admin.role !== "super_admin" && selected.user.role !== "user"} onClick={() => void setRestriction(selected.user)}><ShieldAlert />{selected.user.interactionRestricted ? "解除账号隔离" : "设为隔离账号"}</button><button disabled={selected.user.id === admin.id || (admin.role !== "super_admin" && selected.user.role !== "user")} onClick={() => void resetPassword(selected.user)}><KeyRound />重置密码</button></div>{temporaryPassword && <div className="admin-temp-password"><b>临时密码（仅本次显示）</b><code>{temporaryPassword}</code><p>用户下次登录后必须修改密码。</p></div>}<div className="admin-stats-row"><span><b>{selected.messageStats.total}</b>总消息</span><span><b>{selected.messageStats.last7Days}</b>近 7 天消息</span><span><b>{selected.conversations.length}</b>会话</span><span><b>{selected.friends.length}</b>好友</span></div><h3>登录设备</h3><div className="admin-mini-list">{selected.devices.length ? selected.devices.map((device) => <div key={device.id}><b>{device.ipAddress || "未知 IP"}</b><span>{device.userAgent || "未知设备"}</span><small>最近使用 {formatDate(device.lastUsedAt)}</small></div>) : <p>没有有效登录设备</p>}</div><h3>会话列表</h3><div className="admin-mini-list">{selected.conversations.map((conversation) => <div key={conversation.id}><b>{conversation.name || `会话 #${conversation.id}`}</b><span>{conversation.type} · {conversation.role}</span></div>)}</div><h3>好友列表</h3><div className="admin-chip-list">{selected.friends.map((friend) => <span key={friend.id}>{friend.username} · {friend.status}</span>)}</div></div></section></div>}
  </>;
}

function GroupsView({
  token,
  onNotice,
  canConfigureAi,
}: {
  token: string;
  onNotice: (message: string) => void;
  canConfigureAi: boolean;
}) {
  const [filters, setFilters] = useState({ q: "", type: "group", mandatory: "", deleted: "false", minMembers: "", maxMembers: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AdminGroup, "groups">>({ groups: [], page: 1, pageSize: 20, total: 0 });
  const [selected, setSelected] = useState<GroupDetail | null>(null);
  const [forceQuery, setForceQuery] = useState("");
  const [forceResults, setForceResults] = useState<AdminUser[]>([]);
  const [forceLoading, setForceLoading] = useState(false);
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AdminGroup, "groups">>(`/admin/groups?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);
  async function openDetail(id: number) {
    setForceQuery("");
    setForceResults([]);
    setSelected(await api<GroupDetail>(`/admin/groups/${id}`, {}, token));
  }
  async function saveGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return; const form = new FormData(event.currentTarget);
    const reason = promptAuditReason(`修改群聊“${selected.group.name}”的资料`);
    if (!reason) return;
    await api(`/admin/groups/${selected.group.id}`, { method: "PATCH", body: JSON.stringify({ name: form.get("name"), description: form.get("description"), avatarUrl: selected.group.avatarUrl, backgroundUrl: selected.group.backgroundUrl, reason }) }, token);
    onNotice("群资料已修改"); await load(); await openDetail(selected.group.id);
  }
  async function toggleMandatory() {
    if (!selected) return;
    const mandatory = !selected.group.mandatory;
    const prompt = mandatory
      ? "设为特殊群聊后，现有全部非受限用户会立即加入，以后新注册的非受限用户也会自动加入。确认继续？"
      : "关闭后，现有成员仍会保留，但新注册用户不再自动加入。确认继续？";
    if (!window.confirm(prompt)) return;
    const reason = promptAuditReason(mandatory ? `将“${selected.group.name}”设为特殊群聊` : `关闭“${selected.group.name}”的特殊群聊`);
    if (!reason) return;
    const result = await api<{ mandatory: boolean; addedCount: number }>(`/admin/groups/${selected.group.id}/mandatory`, {
      method: "PATCH",
      body: JSON.stringify({ mandatory, reason }),
    }, token);
    onNotice(mandatory ? `已设为特殊群聊，新增 ${result.addedCount} 位成员` : "已关闭特殊群聊");
    await load();
    await openDetail(selected.group.id);
  }
  async function searchForceUsers() {
    if (!forceQuery.trim()) return setForceResults([]);
    setForceLoading(true);
    try {
      const params = new URLSearchParams({ q: forceQuery.trim(), page: "1", pageSize: "10" });
      const result = await api<Paged<AdminUser, "users">>(`/admin/users?${params}`, {}, token);
      setForceResults(result.users);
    } finally {
      setForceLoading(false);
    }
  }
  async function forceAdd(user: AdminUser) {
    if (!selected) return;
    const reason = promptAuditReason(`强制将“${user.username}”加入“${selected.group.name}”`);
    if (!reason) return;
    const result = await api<{ added: boolean }>(`/admin/groups/${selected.group.id}/members`, {
      method: "POST",
      body: JSON.stringify({ userId: user.id, reason }),
    }, token);
    onNotice(result.added ? `已将 ${user.username} 加入群聊` : `${user.username} 已经在群聊中`);
    await openDetail(selected.group.id);
  }
  async function transferOwner(newOwnerId: number) {
    if (!selected || !window.confirm("确认转让群主？")) return;
    const reason = promptAuditReason(`转让“${selected.group.name}”的群主`);
    if (!reason) return;
    await api(`/admin/groups/${selected.group.id}/owner`, { method: "PATCH", body: JSON.stringify({ newOwnerId, reason }) }, token);
    onNotice("群主已转让"); await openDetail(selected.group.id);
  }
  async function removeMember(userId: number) {
    if (!selected || !window.confirm("确认移除该成员？")) return;
    const reason = promptAuditReason(`从“${selected.group.name}”移除成员 #${userId}`);
    if (!reason) return;
    await api(`/admin/groups/${selected.group.id}/members/${userId}`, { method: "DELETE", body: JSON.stringify({ reason }) }, token);
    onNotice("成员已移除"); await openDetail(selected.group.id); await load();
  }
  async function dissolve() {
    if (!selected || !window.confirm(`确认解散“${selected.group.name}”？群聊将立即对成员隐藏，但可由后台管理员恢复。`)) return;
    const reason = promptAuditReason(`解散群聊“${selected.group.name}”`);
    if (!reason) return;
    await api(`/admin/groups/${selected.group.id}`, { method: "DELETE", body: JSON.stringify({ reason }) }, token);
    onNotice("群聊已软删除，可在“已解散群聊”中恢复"); setSelected(null); await load();
  }
  async function restore() {
    if (!selected || !window.confirm(`确认恢复“${selected.group.name}”？原成员和聊天记录将重新可见。`)) return;
    const reason = promptAuditReason(`恢复群聊“${selected.group.name}”`);
    if (!reason) return;
    await api(`/admin/groups/${selected.group.id}/restore`, { method: "POST", body: JSON.stringify({ reason }) }, token);
    onNotice("群聊、原成员与聊天记录已恢复"); setSelected(null); await load();
  }
  return <>
    <header className="admin-page-heading"><div><span>Group Management</span><h1>群聊管理</h1><p>管理群资料、成员、群主、特殊群聊与已解散群聊</p></div></header>
    <div className="admin-filter-bar">
      <label className="admin-search"><Search /><input placeholder="群名 / ID" value={filters.q} onChange={(event) => setFilters({ ...filters, q: event.target.value })} /></label>
      <select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}><option value="">全部类型</option><option value="group">群聊</option><option value="direct">私聊</option></select>
      <select value={filters.mandatory} onChange={(event) => setFilters({ ...filters, mandatory: event.target.value })}><option value="">全部群聊属性</option><option value="true">仅特殊群聊</option><option value="false">仅普通群聊</option></select>
      <select value={filters.deleted} onChange={(event) => setFilters({ ...filters, deleted: event.target.value })}><option value="false">正常群聊</option><option value="true">已解散群聊</option><option value="all">全部删除状态</option></select>
      <input type="number" min="0" placeholder="最少成员" value={filters.minMembers} onChange={(event) => setFilters({ ...filters, minMembers: event.target.value })} />
      <input type="number" min="0" placeholder="最多成员" value={filters.maxMembers} onChange={(event) => setFilters({ ...filters, maxMembers: event.target.value })} />
      <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
      <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
    </div>
    <div className="admin-table-wrap"><table><thead><tr><th>群聊</th><th>属性</th><th>成员数</th><th>群主 ID</th><th>创建时间</th></tr></thead><tbody>{data.groups.map((group) => <tr key={group.id} onClick={() => void openDetail(group.id)}><td><b>{group.name || `会话 #${group.id}`}</b><small>#{group.id} · {group.type}</small></td><td>{group.deletedAt ? <span className="admin-status suspended">已解散</span> : group.mandatory ? <span className="admin-status special">特殊群聊</span> : "普通群聊"}</td><td>{group.memberCount}</td><td>{group.ownerId || "—"}</td><td>{formatDate(group.createdAt)}</td></tr>)}</tbody></table></div>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
    {selected && <div className="admin-modal-backdrop" onMouseDown={() => setSelected(null)}><section className="admin-modal admin-detail-modal" onMouseDown={(event) => event.stopPropagation()}>
      <header><div><span>CONVERSATION #{selected.group.id}</span><h2>{selected.group.name}</h2></div><button onClick={() => setSelected(null)}><X /></button></header>
      <div className="admin-detail-scroll">
        <div className="admin-user-state">{selected.group.deletedAt && <span className="admin-status suspended">已解散 · {formatDate(selected.group.deletedAt)}</span>}{selected.group.mandatory && <span className="admin-status special"><Star />特殊群聊</span>}</div>
        <div className="admin-stats-row"><span><b>{selected.members.length}</b>成员</span><span><b>{selected.messageStats.total}</b>总消息</span><span><b>{selected.messageStats.today}</b>今日消息</span></div>
        {selected.group.deletedAt ? <section className="admin-special-group-panel"><div><b><RefreshCw />可恢复的群聊</b><p>成员关系、群资料和聊天记录均已保留。恢复后原成员会重新看到该群。</p></div><button onClick={() => void restore()}><RefreshCw />恢复群聊</button></section> : selected.group.type === "group" && <>
          <section className={`admin-special-group-panel ${selected.group.mandatory ? "enabled" : ""}`}><div><b><Star />特殊群聊</b><p>{selected.group.mandatory ? "所有非受限用户均已加入，新注册的非受限用户会自动加入；受限账号会被隔离在群外。" : "开启后会立即拉入所有非受限用户，并持续自动拉入新注册的非受限用户。"}</p></div><button onClick={() => void toggleMandatory()}>{selected.group.mandatory ? "关闭特殊群聊" : "设为特殊群聊"}</button></section>
          {canConfigureAi && (
            <GroupAiAdminCard
              groupId={selected.group.id}
              token={token}
              onNotice={onNotice}
              onChanged={async () => {
                await load();
                await openDetail(selected.group.id);
              }}
            />
          )}
          <form className="admin-edit-form" onSubmit={saveGroup}><label>群名称<input name="name" defaultValue={selected.group.name} /></label><label>群公告 / 简介<textarea name="description" maxLength={500} defaultValue={selected.group.description} /></label><button className="admin-primary">保存群资料修正</button></form>
          <h3>强制添加成员</h3>
          <div className="admin-force-member"><div><input placeholder="输入用户名或用户 ID" value={forceQuery} onChange={(event) => setForceQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void searchForceUsers(); } }} /><button onClick={() => void searchForceUsers()} disabled={forceLoading}><Search />{forceLoading ? "搜索中" : "搜索用户"}</button></div>{forceResults.length > 0 && <div className="admin-force-results">{forceResults.map((user) => { const alreadyMember = selected.members.some((member) => member.memberType !== "ai" && member.id === user.id); return <div key={user.id}><span><b>{user.username}</b><small>#{user.id} · {user.interactionRestricted ? "受限账号" : user.status === "active" ? "正常" : "封禁"}</small></span><button disabled={alreadyMember || user.interactionRestricted} onClick={() => void forceAdd(user)}>{user.interactionRestricted ? "受限账号" : alreadyMember ? "已在群内" : <><UserPlus />加入群聊</>}</button></div>; })}</div>}</div>
          <h3>成员管理</h3>
          <div className="admin-member-list">{selected.members.map((member) => <div key={`${member.memberType || "user"}-${member.id}`} className={member.memberType === "ai" ? "admin-group-ai-member" : ""}><span><b>{member.username}</b><small>#{member.id} · {member.memberType === "ai" ? "AI 角色" : member.role}</small></span><span>{member.memberType === "ai" ? <span className="admin-ai-member-lock"><Bot />不可改权或移除</span> : <>{member.role !== "owner" && <button onClick={() => void transferOwner(member.id)}>设为群主</button>}{member.role !== "owner" && !selected.group.mandatory && <button className="danger" onClick={() => void removeMember(member.id)}>移除</button>}</>}</span></div>)}</div>
          <button className="admin-dissolve" onClick={() => void dissolve()}><Ban />解散群聊</button>
        </>}
      </div>
    </section></div>}
  </>;
}

function MessagesView({ token, onNotice }: { token: string; onNotice: (message: string) => void }) {
  const [filters, setFilters] = useState({ q: "", status: "", type: "", conversationId: "", senderId: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AdminMessage, "messages">>({ messages: [], page: 1, pageSize: 20, total: 0 });
  const [selected, setSelected] = useState<AdminMessageDetail | null>(null);
  const [viewingId, setViewingId] = useState<number | null>(null);
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AdminMessage, "messages">>(`/admin/messages?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);

  async function view(message: AdminMessage) {
    setViewingId(message.id);
    try {
      const detail = await api<AdminMessageDetail>(`/admin/messages/${message.id}`, {}, token);
      setSelected(detail);
      onNotice("消息正文已解密显示，本次查看已写入审计日志");
    } finally {
      setViewingId(null);
    }
  }

  async function recall(message: AdminMessage) {
    const reason = promptAuditReason(`撤回消息 #${message.id}`);
    if (!reason) return;
    await api(`/admin/messages/${message.id}/recall`, {
      method: "PATCH", body: JSON.stringify({ reason }),
    }, token);
    onNotice("消息已由管理员撤回，原文仍保留在后台");
    setSelected(null);
    await load();
  }

  async function remove(message: AdminMessage) {
    if (!window.confirm(`确认删除消息 #${message.id}？消息会从所有用户的会话中隐藏。`)) return;
    const reason = promptAuditReason(`删除消息 #${message.id}`);
    if (!reason) return;
    await api(`/admin/messages/${message.id}`, {
      method: "DELETE", body: JSON.stringify({ reason }),
    }, token);
    onNotice("消息已软删除并通知在线会话成员");
    setSelected(null);
    await load();
  }

  return <>
    <header className="admin-page-heading"><div><span>Message Moderation</span><h1>消息管理</h1><p>全局搜索消息、查看撤回原文，并执行管理员撤回或删除。</p></div><button onClick={() => void load()}><RefreshCw />刷新</button></header>
    <div className="admin-filter-bar">
      <label className="admin-search"><Search /><input placeholder="原文 / 发送者 / 消息 ID" value={filters.q} onChange={(event) => { setPage(1); setFilters({ ...filters, q: event.target.value }); }} /></label>
      <input type="number" min="1" placeholder="会话 ID" value={filters.conversationId} onChange={(event) => setFilters({ ...filters, conversationId: event.target.value })} />
      <input type="number" min="1" placeholder="发送者 ID" value={filters.senderId} onChange={(event) => setFilters({ ...filters, senderId: event.target.value })} />
      <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">全部状态</option><option value="active">正常</option><option value="recalled">已撤回</option><option value="deleted">已删除</option></select>
      <select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}><option value="">全部类型</option><option value="text">文字</option><option value="image">图片</option><option value="file">文件</option><option value="system">系统</option></select>
      <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
      <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
    </div>
    <div className="admin-content-list">
      {data.messages.map((message) => <article className="admin-content-card" key={message.id}>
        <header><div><b>{message.sender.username}</b><small>消息 #{message.id} · 用户 #{message.sender.id} · 会话 #{message.conversationId} {message.conversationName && `· ${message.conversationName}`}</small></div><span className={`admin-status ${message.deletedAt || message.recalledAt ? "suspended" : "active"}`}>{message.deletedAt ? "已删除" : message.recalledAt ? "已撤回" : "正常"}</span></header>
        <div className="admin-message-concealed"><LockKeyhole /><span><b>消息正文已隐藏</b><small>共 {message.contentLength} 个字符；主动查看会记录管理员、时间和来源地址。</small></span></div>
        <div className="admin-content-meta"><span>{message.messageType}</span><span>{formatDate(message.createdAt)}</span>{message.recalledAt && <span>撤回：{formatDate(message.recalledAt)} · {message.recallerName || message.recalledBy}</span>}{message.deletedAt && <span>删除：{formatDate(message.deletedAt)} · {message.deleterName || message.deletedBy}</span>}</div>
        {message.deleteReason && <p className="admin-content-reason">删除原因：{message.deleteReason}</p>}
        <footer><span>敏感内容按需访问</span><div><button disabled={viewingId === message.id} onClick={() => void view(message)}><Eye />{viewingId === message.id ? "读取中…" : "查看内容"}</button></div></footer>
      </article>)}
      {!data.messages.length && <div className="admin-loading-block">没有符合条件的消息</div>}
    </div>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
    {selected && <div className="admin-modal-backdrop" onMouseDown={() => setSelected(null)}>
      <section className="admin-modal admin-detail-modal admin-message-detail" onMouseDown={(event) => event.stopPropagation()}>
        <header><div><span>AUDITED MESSAGE VIEW</span><h2>消息 #{selected.id}</h2></div><button onClick={() => setSelected(null)} aria-label="关闭消息详情"><X /></button></header>
        <div className="admin-detail-scroll">
          <div className="admin-message-audit-notice"><ShieldCheck /><span><b>隐私访问已留痕</b><small>此次正文查看已写入审计日志，审计记录不包含消息正文。</small></span></div>
          <dl className="admin-message-facts">
            <div><dt>发送者</dt><dd>{selected.sender.username} #{selected.sender.id}</dd></div>
            <div><dt>会话</dt><dd>#{selected.conversationId} {selected.conversationName}</dd></div>
            <div><dt>类型</dt><dd>{selected.messageType}</dd></div>
            <div><dt>发送时间</dt><dd>{formatDate(selected.createdAt)}</dd></div>
          </dl>
          <h3>消息正文</h3>
          <pre className="admin-message-original">{selected.content || "（空消息）"}</pre>
          <details className="admin-message-metadata"><summary>查看 metadata</summary><pre>{JSON.stringify(selected.metadata, null, 2)}</pre></details>
          {selected.recalledAt && <p className="admin-content-reason">已撤回：{formatDate(selected.recalledAt)} · {selected.recallerName || selected.recalledBy}</p>}
          {selected.deletedAt && <p className="admin-content-reason">已删除：{formatDate(selected.deletedAt)} · {selected.deleterName || selected.deletedBy}<br />原因：{selected.deleteReason}</p>}
          <div className="admin-action-row">
            {!selected.recalledAt && !selected.deletedAt && <button onClick={() => void recall(selected)}><RefreshCw />管理员撤回</button>}
            {!selected.deletedAt && <button className="danger" onClick={() => void remove(selected)}><Trash2 />删除消息</button>}
          </div>
        </div>
      </section>
    </div>}
  </>;
}

function ReportsView({ token, onNotice }: { token: string; onNotice: (message: string) => void }) {
  const [filters, setFilters] = useState({ q: "", status: "pending", type: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AdminReport, "reports">>({ reports: [], page: 1, pageSize: 20, total: 0 });
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AdminReport, "reports">>(`/admin/reports?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);

  async function handle(report: AdminReport, status: "reviewing" | "resolved" | "rejected") {
    const label = status === "reviewing" ? "开始处理" : status === "resolved" ? "确认违规并完成处理" : "驳回举报";
    const resolution = promptAuditReason(`${label}：举报 #${report.id}`);
    if (!resolution) return;
    await api(`/admin/reports/${report.id}`, {
      method: "PATCH", body: JSON.stringify({ status, resolution }),
    }, token);
    onNotice("举报状态已更新");
    await load();
  }

  return <>
    <header className="admin-page-heading"><div><span>Report Center</span><h1>举报处理</h1><p>查看用户提交的内容快照并记录处理结论。</p></div><button onClick={() => void load()}><RefreshCw />刷新</button></header>
    <div className="admin-filter-bar">
      <label className="admin-search"><Search /><input placeholder="举报原因 / 用户 / 目标 ID" value={filters.q} onChange={(event) => { setPage(1); setFilters({ ...filters, q: event.target.value }); }} /></label>
      <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">全部状态</option><option value="pending">待处理</option><option value="reviewing">处理中</option><option value="resolved">已处理</option><option value="rejected">已驳回</option></select>
      <select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}><option value="">全部目标</option><option value="message">消息</option><option value="moment">动态</option><option value="user">用户</option><option value="conversation">会话</option></select>
      <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
      <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
    </div>
    <div className="admin-content-list">
      {data.reports.map((report) => <article className="admin-content-card report" key={report.id}>
        <header><div><b>举报 #{report.id} · {report.targetType} #{report.targetId}</b><small>举报人：{report.reporter.username}{report.reporter.id ? ` #${report.reporter.id}` : ""} · {formatDate(report.createdAt)}</small></div><span className={`admin-status ${report.status === "pending" ? "suspended" : report.status === "resolved" ? "active" : ""}`}>{report.status}</span></header>
        <p className="admin-report-reason"><Flag />{report.reason}</p>
        <pre>{JSON.stringify(report.targetSnapshot, null, 2)}</pre>
        {report.resolution && <p className="admin-content-reason">处理说明：{report.resolution} · {report.handler?.username || "管理员"}</p>}
        <footer><span>最后更新：{formatDate(report.updatedAt)}</span><div>{report.status === "pending" && <button onClick={() => void handle(report, "reviewing")}><Eye />开始处理</button>}{report.status !== "resolved" && <button onClick={() => void handle(report, "resolved")}><CheckCircle2 />确认处理</button>}{report.status !== "rejected" && <button className="danger" onClick={() => void handle(report, "rejected")}><X />驳回</button>}</div></footer>
      </article>)}
      {!data.reports.length && <div className="admin-loading-block">没有符合条件的举报</div>}
    </div>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
  </>;
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function FilesView({ token, onNotice }: { token: string; onNotice: (message: string) => void }) {
  const [prefix, setPrefix] = useState("");
  const [appliedPrefix, setAppliedPrefix] = useState("");
  const [files, setFiles] = useState<AdminFile[]>([]);
  const [continuation, setContinuation] = useState("");
  const [nextContinuation, setNextContinuation] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingDelete, setPendingDelete] = useState<AdminFile | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleting, setDeleting] = useState(false);
  const load = useCallback(async (tokenValue = continuation, prefixValue = appliedPrefix) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ prefix: prefixValue, continuationToken: tokenValue, limit: "100" });
      const result = await api<{ files: AdminFile[]; nextContinuationToken: string }>(`/admin/files?${params}`, {}, token);
      setFiles(result.files);
      setNextContinuation(result.nextContinuationToken || "");
    } finally {
      setLoading(false);
    }
  }, [appliedPrefix, continuation, token]);
  useEffect(() => { void load(); }, [load]);

  function requestDelete(file: AdminFile) {
    setPendingDelete(file);
    setDeleteReason("");
  }

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (!pendingDelete || deleteReason.trim().length < 3) {
      onNotice("请填写至少 3 个字符的删除原因");
      return;
    }
    setDeleting(true);
    try {
      await api("/admin/files", {
        method: "DELETE",
        body: JSON.stringify({ key: pendingDelete.key, reason: deleteReason.trim() }),
      }, token);
      setPendingDelete(null);
      setDeleteReason("");
      onNotice("违规文件已从 MinIO 永久删除");
      await load();
    } finally {
      setDeleting(false);
    }
  }

  function search(event: FormEvent) {
    event.preventDefault();
    setHistory([]);
    setContinuation("");
    setAppliedPrefix(prefix);
    if (!continuation && prefix === appliedPrefix) void load("", prefix);
  }
  function next() {
    if (!nextContinuation) return;
    setHistory((current) => [...current, continuation]);
    setContinuation(nextContinuation);
  }
  function previous() {
    const previousToken = history.at(-1);
    if (previousToken === undefined) return;
    setHistory((current) => current.slice(0, -1));
    setContinuation(previousToken);
  }

  return <>
    <header className="admin-page-heading"><div><span>Object Storage</span><h1>文件管理</h1><p>直接查看 MinIO 对象，并永久删除违规文件。</p></div><button onClick={() => void load()}><RefreshCw />刷新</button></header>
    <form className="admin-file-toolbar" onSubmit={search}><Search /><input value={prefix} onChange={(event) => setPrefix(event.target.value)} placeholder="按对象 key 前缀筛选，例如 2026/07/" /><button>查询</button></form>
    {loading ? <div className="admin-loading-block">正在读取 MinIO 文件列表…</div> : <div className="admin-file-grid">
      {files.map((file) => <article key={file.key}><a href={file.url} target="_blank" rel="noreferrer"><File /><span><b>{file.key.split("/").at(-1)}</b><small>{file.key}</small></span></a><div><span>{formatBytes(file.size)}</span><span>{formatDate(file.lastModified)}</span></div><footer><span>ETag {file.etag.slice(0, 12)}</span><button type="button" onClick={() => requestDelete(file)}><Trash2 />永久删除</button></footer></article>)}
      {!files.length && <div className="admin-loading-block">没有找到文件</div>}
    </div>}
    <div className="admin-pager"><span>当前页 {files.length} 个对象</span><button disabled={!history.length} onClick={previous}><ChevronLeft /></button><button disabled={!nextContinuation} onClick={next}><ChevronRight /></button></div>
    {pendingDelete && <div className="admin-modal-backdrop" onMouseDown={() => !deleting && setPendingDelete(null)}>
      <form className="admin-modal admin-delete-modal" onSubmit={remove} onMouseDown={(event) => event.stopPropagation()}>
        <header><div><span>PERMANENT DELETE</span><h2>永久删除文件</h2></div><button type="button" disabled={deleting} onClick={() => setPendingDelete(null)} aria-label="关闭删除确认"><X /></button></header>
        <div className="admin-delete-confirm">
          <ShieldAlert />
          <div><b>这项操作无法撤销</b><p>引用此对象的消息、头像或动态图片将无法继续显示。</p></div>
          <code>{pendingDelete.key}</code>
          <label>删除原因<textarea required minLength={3} maxLength={500} autoFocus value={deleteReason} onChange={(event) => setDeleteReason(event.target.value)} placeholder="请说明违规内容及处理依据" /></label>
        </div>
        <footer><button type="button" disabled={deleting} onClick={() => setPendingDelete(null)}>取消</button><button className="danger" disabled={deleting || deleteReason.trim().length < 3}>{deleting ? "正在删除…" : <><Trash2 />确认永久删除</>}</button></footer>
      </form>
    </div>}
  </>;
}

function MomentsView({ token, onNotice }: { token: string; onNotice: (message: string) => void }) {
  const [filters, setFilters] = useState({ q: "", status: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AdminMoment, "moments">>({ moments: [], page: 1, pageSize: 20, total: 0 });
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AdminMoment, "moments">>(`/admin/moments?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);

  async function moderate(moment: AdminMoment) {
    const hiding = moment.status === "visible";
    let reason = "";
    if (hiding) {
      const input = window.prompt("请输入屏蔽原因（用户不可在动态广场看到被屏蔽内容）：", "不符合社区规范");
      if (input === null) return;
      reason = input.trim();
    } else if (!window.confirm("确认恢复展示这条动态？")) {
      return;
    }
    await api(`/admin/moments/${moment.id}/moderation`, {
      method: "PATCH",
      body: JSON.stringify({ status: hiding ? "hidden" : "visible", reason }),
    }, token);
    onNotice(hiding ? "动态已屏蔽" : "动态已恢复展示");
    await load();
  }

  async function remove(moment: AdminMoment) {
    if (!window.confirm(`确认永久删除 ${moment.author.username} 的这条动态？此操作不可恢复。`)) return;
    const reason = promptAuditReason(`永久删除 ${moment.author.username} 的动态 #${moment.id}`);
    if (!reason) return;
    await api(`/admin/moments/${moment.id}`, { method: "DELETE", body: JSON.stringify({ reason }) }, token);
    onNotice("动态已永久删除并记录审计");
    await load();
  }

  return <>
    <header className="admin-page-heading"><div><span>Moment Moderation</span><h1>动态管理</h1><p>审核全站公开动态并处理不合规内容</p></div></header>
    <div className="admin-filter-bar">
      <label className="admin-search"><Search /><input placeholder="内容 / 用户名 / 动态 ID" value={filters.q} onChange={(event) => { setPage(1); setFilters({ ...filters, q: event.target.value }); }} /></label>
      <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">全部展示状态</option><option value="visible">正常展示</option><option value="hidden">已屏蔽</option></select>
      <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
      <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
    </div>
    <div className="admin-moment-list">{data.moments.length ? data.moments.map((moment) => <article className={moment.status === "hidden" ? "hidden" : ""} key={moment.id}>
      <header><span><b>{moment.author.username}</b><small>用户 #{moment.author.id} · 动态 #{moment.id}</small></span><span className={`admin-status ${moment.status === "hidden" ? "suspended" : ""}`}>{moment.status === "hidden" ? "已屏蔽" : "正常展示"}</span></header>
      <p>{moment.content || "（仅图片动态）"}</p>
      {moment.imageUrls.length > 0 && <div className="admin-moment-images">{moment.imageUrls.map((url, index) => <img src={url} alt={`动态图片 ${index + 1}`} key={`${url}-${index}`} />)}</div>}
      {moment.status === "hidden" && <div className="admin-moderation-reason"><EyeOff />屏蔽原因：{moment.moderationReason || "未填写原因"} · {formatDate(moment.moderatedAt)}</div>}
      <footer><span>{moment.likeCount} 点赞 · {moment.commentCount} 评价 · {formatDate(moment.createdAt)}</span><div><button onClick={() => void moderate(moment)}>{moment.status === "visible" ? <><EyeOff />屏蔽</> : <><Eye />恢复</>}</button><button className="danger" onClick={() => void remove(moment)}><Trash2 />永久删除</button></div></footer>
    </article>) : <div className="admin-loading-block">没有符合条件的动态</div>}</div>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
  </>;
}

function AuditView({ token, admin, onNotice }: { token: string; admin: Admin; onNotice: (message: string) => void }) {
  const [filters, setFilters] = useState({ admin: "", action: "", target: "", from: "", to: "", archived: "false" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Paged<AuditLog, "logs">>({ logs: [], page: 1, pageSize: 20, total: 0 });
  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "20", ...filters });
    setData(await api<Paged<AuditLog, "logs">>(`/admin/audit?${params}`, {}, token));
  }, [filters, page, token]);
  useEffect(() => { void load(); }, [load]);
  async function archiveLogs() {
    const reason = promptAuditReason("手动归档 180 天以前的审计日志");
    if (!reason) return;
    const result = await api<{ archivedCount: number }>("/admin/audit/archive", {
      method: "POST", body: JSON.stringify({ retentionDays: 180, reason }),
    }, token);
    onNotice(`已归档 ${result.archivedCount} 条审计日志`);
    await load();
  }
  return <>
    <header className="admin-page-heading"><div><span>Audit Logs</span><h1>审计日志</h1><p>{admin.role === "super_admin" ? "查看全部管理员操作记录；180 天以前记录自动归档。" : "查看自己的管理操作记录"}</p></div>{admin.role === "super_admin" && <button onClick={() => void archiveLogs()}><Archive />立即归档</button>}</header>
    <div className="admin-filter-bar">
      {admin.role === "super_admin" && <input placeholder="管理员 / ID" value={filters.admin} onChange={(event) => setFilters({ ...filters, admin: event.target.value })} />}
      <input placeholder="操作类型" value={filters.action} onChange={(event) => setFilters({ ...filters, action: event.target.value })} />
      <input placeholder="目标 / ID" value={filters.target} onChange={(event) => setFilters({ ...filters, target: event.target.value })} />
      <select value={filters.archived} onChange={(event) => { setPage(1); setFilters({ ...filters, archived: event.target.value }); }}><option value="false">活跃日志</option><option value="true">归档日志</option></select>
      <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
      <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
    </div>
    <div className="admin-table-wrap"><table><thead><tr><th>管理员</th><th>操作</th><th>目标</th><th>IP</th><th>时间</th></tr></thead><tbody>{data.logs.map((log) => <tr key={log.id}><td><b>{log.adminName}</b><small>#{log.adminId || "deleted"}</small></td><td>{log.action}</td><td>{log.targetType} #{log.targetId || "—"}</td><td>{log.ipAddress || "—"}</td><td>{formatDate(log.createdAt)}</td></tr>)}</tbody></table></div>
    <Pager page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
  </>;
}
