import assert from "node:assert/strict";

const [baseArg = "http://127.0.0.1", adminUsername, adminPassword, targetUsername, targetPassword] =
  process.argv.slice(2);
const base = baseArg.replace(/\/$/, "");
if (!adminUsername || !adminPassword || !targetUsername || !targetPassword) {
  throw new Error(
    "用法: node scripts/admin-presence-smoke.mjs <base> <admin> <admin-password> <target> <target-password>",
  );
}

async function request(path, options = {}, token) {
  const response = await fetch(`${base}/api${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

function waitFor(ws, type, timeout = 7000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`未收到 ${type}`)), timeout);
    ws.addEventListener("message", (event) => {
      const packet = JSON.parse(event.data);
      if (packet.type !== type) return;
      clearTimeout(timer);
      resolve(packet);
    });
  });
}

const adminLogin = await request("/admin/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: adminUsername, password: adminPassword }),
});
const targetLogin = await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: targetPassword }),
});
const targetSearch = await request(
  `/admin/users?q=${encodeURIComponent(targetUsername)}&page=1&pageSize=10`,
  {},
  adminLogin.accessToken,
);
const target = targetSearch.users.find((user) => user.username === targetUsername);
assert(target);

const wsBase = base.replace(/^http/, "ws");
const socket = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(targetLogin.accessToken)}`);
const authenticated = waitFor(socket, "auth.ok");
await authenticated;
const forcedOffline = waitFor(socket, "auth.suspended");
await request(`/admin/users/${target.id}/status`, {
  method: "PATCH",
  body: JSON.stringify({ status: "suspended", reason: "在线状态强制下线回归测试" }),
}, adminLogin.accessToken);
await forcedOffline;
const detail = await request(`/admin/users/${target.id}`, {}, adminLogin.accessToken);
assert.equal(detail.user.online, false);
await request(`/admin/users/${target.id}/status`, {
  method: "PATCH",
  body: JSON.stringify({ status: "active", reason: "在线状态回归测试完成" }),
}, adminLogin.accessToken);
socket.close();

console.log(JSON.stringify({ ok: true, targetUserId: target.id, onlineAfterSuspension: detail.user.online }, null, 2));
