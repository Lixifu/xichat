import assert from "node:assert/strict";

const [baseArg = "http://127.0.0.1", adminUsername, adminPassword, targetUsername, targetPassword,
  lowerAdminUsername, lowerAdminPassword] =
  process.argv.slice(2);
const base = baseArg.replace(/\/$/, "");

if (!adminUsername || !adminPassword || !targetUsername || !targetPassword) {
  throw new Error("用法: node scripts/admin-smoke.mjs <base> <admin> <admin-password> <target-user> <target-password>");
}

async function request(path, options = {}, token, expectedStatus) {
  const response = await fetch(`${base}/api${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (expectedStatus !== undefined) {
    assert.equal(response.status, expectedStatus, `${path}: ${JSON.stringify(payload)}`);
    return payload;
  }
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

async function loginAdminWithCookie(username, password) {
  const response = await fetch(`${base}/api/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`/admin/auth/login: ${response.status} ${JSON.stringify(payload)}`);
  return { payload, cookie: response.headers.get("set-cookie") || "" };
}

function waitForSocket(ws, timeout = 7000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("未收到强制下线事件")), timeout);
    ws.addEventListener("message", (event) => {
      const packet = JSON.parse(event.data);
      if (packet.type !== "auth.suspended") return;
      clearTimeout(timer);
      resolve(packet);
    });
  });
}

const initialAdminSession = await loginAdminWithCookie(adminUsername, adminPassword);
const adminLogin = initialAdminSession.payload;
assert(["admin", "super_admin"].includes(adminLogin.admin.role));
assert(initialAdminSession.cookie.startsWith("admin_refresh_token="));
assert(!initialAdminSession.cookie.startsWith("refresh_token="));
let adminToken = adminLogin.accessToken;
const adminClaims = JSON.parse(Buffer.from(adminToken.split(".")[1], "base64url").toString("utf8"));
assert(adminClaims.exp - adminClaims.iat <= 60 * 60);
assert(adminClaims.exp - adminClaims.iat >= 59 * 60);
assert.equal(adminClaims.scope, "admin");
const adminRefreshCookie = initialAdminSession.cookie.split(";")[0];
const refreshedAdmin = await request("/admin/auth/refresh", {
  method: "POST",
  headers: { Cookie: adminRefreshCookie },
});
assert.equal(refreshedAdmin.admin.id, adminLogin.admin.id);
assert.equal(refreshedAdmin.admin.role, adminLogin.admin.role);
assert.equal(
  JSON.parse(Buffer.from(refreshedAdmin.accessToken.split(".")[1], "base64url").toString("utf8")).scope,
  "admin",
);

let lowerAdminToken = "";
if (lowerAdminUsername && lowerAdminPassword) {
  const lowerAdminLogin = await request("/admin/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: lowerAdminUsername, password: lowerAdminPassword }),
  });
  assert.equal(lowerAdminLogin.admin.role, "admin");
  lowerAdminToken = lowerAdminLogin.accessToken;
  await request(`/admin/users/${adminLogin.admin.id}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status: "suspended", reason: "权限边界回归测试" }),
  }, lowerAdminLogin.accessToken, 403);
  await request(`/admin/users/${adminLogin.admin.id}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ reason: "权限边界回归测试" }),
  }, lowerAdminLogin.accessToken, 403);
}

const dashboard = await request("/admin/dashboard", {}, adminToken);
assert(dashboard.usersTotal > 0);
const adminSelfDetail = await request(`/admin/users/${adminLogin.admin.id}`, {}, adminToken);
const now = Date.now();
assert(adminSelfDetail.devices.some((device) => {
  const expiresAt = Date.parse(device.expiresAt);
  return device.sessionType === "admin" &&
    expiresAt >= now + 7 * 60 * 60 * 1000 &&
    expiresAt <= now + (8 * 60 + 5) * 60 * 1000;
}), "管理员 refresh token 不是约 8 小时");

if (lowerAdminToken) {
  await request("/admin/admins?page=1&pageSize=10", {}, lowerAdminToken, 403);
  await request(`/admin/admins/${adminLogin.admin.id}/permissions`, {
    method: "PATCH",
    body: JSON.stringify({ permissions: ["dashboard"], reason: "普通管理员越权回归测试" }),
  }, lowerAdminToken, 403);
}
const administrators = await request("/admin/admins?page=1&pageSize=20", {}, adminToken);
assert(administrators.admins.some((entry) => entry.id === adminLogin.admin.id));

const suffix = `${Date.now()}`.slice(-8);
const groupOwner = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `admin_owner_${suffix}`, password: "Admin-smoke-pass!" }),
});
const groupMember = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `admin_member_${suffix}`, password: "Admin-smoke-pass!" }),
});
const forcedUser = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `admin_forced_${suffix}`, password: "Admin-smoke-pass!" }),
});

if (lowerAdminToken) {
  await request(`/admin/users/${groupOwner.user.id}/role`, {
    method: "PATCH",
    body: JSON.stringify({ role: "admin", reason: "普通管理员越权回归测试" }),
  }, lowerAdminToken, 403);
}
await request(`/admin/admins/${groupOwner.user.id}`, {
  method: "POST",
  body: JSON.stringify({
    permissions: ["dashboard", "users", "groups", "moments", "audit"],
    reason: "管理员设置接口回归测试",
  }),
}, adminToken);
await request("/admin/dashboard", {}, groupOwner.accessToken, 401);
const promotedAdminLogin = await request("/admin/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: groupOwner.user.username, password: "Admin-smoke-pass!" }),
});
assert.equal(promotedAdminLogin.admin.role, "admin");
const promotedClaims = JSON.parse(
  Buffer.from(promotedAdminLogin.accessToken.split(".")[1], "base64url").toString("utf8"),
);
assert.equal(promotedClaims.scope, "admin");
assert(promotedClaims.exp - promotedClaims.iat <= 60 * 60);
await request(`/users?q=${encodeURIComponent(groupMember.user.username)}`, {}, promotedAdminLogin.accessToken, 401);
await request(`/admin/admins/${groupOwner.user.id}/permissions`, {
  method: "PATCH",
  body: JSON.stringify({ permissions: ["dashboard"], reason: "管理员权限限制回归测试" }),
}, adminToken);
await request("/admin/dashboard", {}, promotedAdminLogin.accessToken);
await request("/admin/users?page=1&pageSize=5", {}, promotedAdminLogin.accessToken, 403);
await request("/admin/admins?page=1&pageSize=5", {}, promotedAdminLogin.accessToken, 403);
await request(`/admin/admins/${groupOwner.user.id}`, {
  method: "DELETE",
  body: JSON.stringify({ reason: "管理员移除接口回归测试完成" }),
}, adminToken);
await request("/admin/dashboard", {}, promotedAdminLogin.accessToken, 403);

const users = await request(`/admin/users?q=${encodeURIComponent(targetUsername)}&page=1&pageSize=10`, {}, adminToken);
const target = users.users.find((user) => user.username === targetUsername);
assert(target, "后台用户搜索未找到测试用户");

const detail = await request(`/admin/users/${target.id}`, {}, adminToken);
assert.equal(detail.user.id, target.id);
assert(Array.isArray(detail.conversations));
assert(Array.isArray(detail.friends));
assert(Array.isArray(detail.devices));

await request(`/admin/users/${target.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
const restrictedUsers = await request(`/admin/users?q=${encodeURIComponent(targetUsername)}&restricted=true`, {}, adminToken);
assert(restrictedUsers.users.some((user) => user.id === target.id && user.interactionRestricted));

const targetLogin = await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: targetPassword }),
});
const hiddenSearch = await request(`/users?q=${encodeURIComponent(targetUsername)}`, {}, targetLogin.accessToken);
assert(!hiddenSearch.users.some((user) => user.id === target.id));

await request(`/admin/users/${target.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: false }),
}, adminToken);
const unrestrictedUsers = await request(`/admin/users?q=${encodeURIComponent(targetUsername)}&restricted=false`, {}, adminToken);
assert(unrestrictedUsers.users.some((user) => user.id === target.id && !user.interactionRestricted));

let suspendedEvent;
if (process.env.SKIP_WS !== "1") {
  const wsBase = (process.env.WS_BASE || base).replace(/^http/, "ws");
  const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(targetLogin.accessToken)}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  suspendedEvent = waitForSocket(ws);
}
await request(`/admin/users/${target.id}/status`, {
  method: "PATCH",
  body: JSON.stringify({ status: "suspended" }),
}, adminToken, 400);
await request(`/admin/users/${target.id}/status`, {
  method: "PATCH",
  body: JSON.stringify({ status: "suspended", reason: "后台封禁功能回归测试" }),
}, adminToken);
if (suspendedEvent) await suspendedEvent;
const suspendedDetail = await request(`/admin/users/${target.id}`, {}, adminToken);
assert.equal(suspendedDetail.user.online, false);

await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: targetPassword }),
}, undefined, 403);

await request(`/admin/users/${target.id}/status`, {
  method: "PATCH",
  body: JSON.stringify({ status: "active", reason: "后台解封功能回归测试" }),
}, adminToken);

const restoredLogin = await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: targetPassword }),
});
assert(restoredLogin.accessToken);

await request(`/admin/users/${target.id}/reset-password`, {
  method: "POST",
  body: JSON.stringify({}),
}, adminToken, 400);
const reset = await request(`/admin/users/${target.id}/reset-password`, {
  method: "POST",
  body: JSON.stringify({ reason: "用户申请管理员协助重置密码" }),
}, adminToken);
assert(reset.temporaryPassword.length >= 8);
await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: targetPassword }),
}, undefined, 401);
const temporaryLogin = await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: targetUsername, password: reset.temporaryPassword }),
});
assert.equal(temporaryLogin.user.mustChangePassword, true);
await request("/auth/password", {
  method: "POST",
  body: JSON.stringify({
    oldPassword: reset.temporaryPassword,
    newPassword: targetPassword,
    confirmPassword: targetPassword,
  }),
}, temporaryLogin.accessToken);

const groups = await request("/admin/groups?page=1&pageSize=10", {}, adminToken);
assert(Array.isArray(groups.groups));
if (groups.groups.length) {
  const groupDetail = await request(`/admin/groups/${groups.groups[0].id}`, {}, adminToken);
  assert(Array.isArray(groupDetail.members));
  assert(groupDetail.messageStats);
}

await request("/friends", {
  method: "POST",
  body: JSON.stringify({ friendId: groupMember.user.id }),
}, groupOwner.accessToken);
await request(`/friends/${groupOwner.user.id}/accept`, { method: "POST" }, groupMember.accessToken);
const managedGroup = await request("/conversations", {
  method: "POST",
  body: JSON.stringify({
    type: "group",
    name: `后台管理测试群 ${suffix}`,
    memberIds: [groupMember.user.id],
  }),
}, groupOwner.accessToken);

const adminMoment = await request("/moments", {
  method: "POST",
  body: JSON.stringify({ content: `后台动态审核测试 ${suffix}`, imageUrls: [] }),
}, groupOwner.accessToken);
let adminMoments = await request(`/admin/moments?q=${adminMoment.moment.id}`, {}, adminToken);
assert(adminMoments.moments.some((moment) => moment.id === adminMoment.moment.id && moment.status === "visible"));
await request(`/admin/moments/${adminMoment.moment.id}/moderation`, {
  method: "PATCH",
  body: JSON.stringify({ status: "hidden", reason: "自动化审核测试" }),
}, adminToken);
const hiddenPublicMoments = await request("/moments?limit=50", {}, groupMember.accessToken);
assert(!hiddenPublicMoments.moments.some((moment) => moment.id === adminMoment.moment.id));
await request(`/moments/${adminMoment.moment.id}/likes`, { method: "POST" }, groupMember.accessToken, 404);
adminMoments = await request(`/admin/moments?q=${adminMoment.moment.id}&status=hidden`, {}, adminToken);
assert(adminMoments.moments.some((moment) => moment.id === adminMoment.moment.id && moment.moderationReason === "自动化审核测试"));
await request(`/admin/moments/${adminMoment.moment.id}/moderation`, {
  method: "PATCH",
  body: JSON.stringify({ status: "visible", reason: "" }),
}, adminToken);
const restoredPublicMoments = await request("/moments?limit=50", {}, groupMember.accessToken);
assert(restoredPublicMoments.moments.some((moment) => moment.id === adminMoment.moment.id));
await request(`/admin/moments/${adminMoment.moment.id}`, { method: "DELETE" }, adminToken);
adminMoments = await request(`/admin/moments?q=${adminMoment.moment.id}`, {}, adminToken);
assert(!adminMoments.moments.some((moment) => moment.id === adminMoment.moment.id));

await request(`/admin/groups/${managedGroup.conversation.id}`, {
  method: "PATCH",
  body: JSON.stringify({
    name: `已修正群名 ${suffix}`,
    description: "后台管理员修正的群公告",
    avatarUrl: "",
    backgroundUrl: "",
  }),
}, adminToken);
let managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert.equal(managedDetail.group.name, `已修正群名 ${suffix}`);

const forcedAdd = await request(`/admin/groups/${managedGroup.conversation.id}/members`, {
  method: "POST",
  body: JSON.stringify({ userId: forcedUser.user.id }),
}, adminToken);
assert.equal(forcedAdd.added, true);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(managedDetail.members.some((member) => member.id === forcedUser.user.id));
await request(`/admin/users/${forcedUser.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
await request(`/admin/groups/${managedGroup.conversation.id}/members`, {
  method: "POST",
  body: JSON.stringify({ userId: forcedUser.user.id }),
}, adminToken, 409);

const mandatoryResult = await request(`/admin/groups/${managedGroup.conversation.id}/mandatory`, {
  method: "PATCH",
  body: JSON.stringify({ mandatory: true }),
}, adminToken);
assert.equal(mandatoryResult.mandatory, true);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert.equal(managedDetail.group.mandatory, true);
assert(!managedDetail.members.some((member) => member.id === forcedUser.user.id));
const mandatoryGroups = await request(`/admin/groups?mandatory=true&q=${managedGroup.conversation.id}`, {}, adminToken);
assert(mandatoryGroups.groups.some((group) => group.id === managedGroup.conversation.id && group.mandatory));
const restoredForcedUser = await request(`/admin/users/${forcedUser.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: false }),
}, adminToken);
assert(restoredForcedUser.addedMandatoryGroups >= 1);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(managedDetail.members.some((member) => member.id === forcedUser.user.id));
const isolatedForcedUser = await request(`/admin/users/${forcedUser.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
assert(isolatedForcedUser.removedMandatoryGroups >= 1);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(!managedDetail.members.some((member) => member.id === forcedUser.user.id));

const lateUser = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `admin_late_${suffix}`, password: "Admin-smoke-pass!" }),
});
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(managedDetail.members.some((member) => member.id === lateUser.user.id));
await request(`/conversations/${managedGroup.conversation.id}/members/me`, { method: "DELETE" }, lateUser.accessToken, 403);
await request(`/conversations/${managedGroup.conversation.id}`, { method: "DELETE" }, groupOwner.accessToken, 403);
await request(`/admin/groups/${managedGroup.conversation.id}/members/${groupMember.user.id}`, {
  method: "DELETE",
}, adminToken, 409);

await request(`/admin/groups/${managedGroup.conversation.id}/owner`, {
  method: "PATCH",
  body: JSON.stringify({ newOwnerId: groupMember.user.id }),
}, adminToken);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert.equal(managedDetail.group.ownerId, groupMember.user.id);
assert.equal(managedDetail.members.find((member) => member.id === groupMember.user.id).role, "owner");

await request(`/admin/groups/${managedGroup.conversation.id}/mandatory`, {
  method: "PATCH",
  body: JSON.stringify({ mandatory: false }),
}, adminToken);
await request(`/admin/groups/${managedGroup.conversation.id}/members/${groupOwner.user.id}`, {
  method: "DELETE",
}, adminToken);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(!managedDetail.members.some((member) => member.id === groupOwner.user.id));

await request(`/admin/groups/${managedGroup.conversation.id}`, { method: "DELETE" }, adminToken);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert(managedDetail.group.deletedAt);
const archivedGroups = await request(
  `/admin/groups?deleted=true&q=${managedGroup.conversation.id}`,
  {},
  adminToken,
);
assert(archivedGroups.groups.some((group) =>
  group.id === managedGroup.conversation.id && group.deletedAt));
const hiddenFromMember = await request("/conversations", {}, groupMember.accessToken);
assert(!hiddenFromMember.conversations.some((conversation) =>
  conversation.id === managedGroup.conversation.id));
await request(`/admin/groups/${managedGroup.conversation.id}/restore`, { method: "POST" }, adminToken);
managedDetail = await request(`/admin/groups/${managedGroup.conversation.id}`, {}, adminToken);
assert.equal(managedDetail.group.deletedAt, "");
const restoredForMember = await request("/conversations", {}, groupMember.accessToken);
assert(restoredForMember.conversations.some((conversation) =>
  conversation.id === managedGroup.conversation.id));
await request(`/admin/groups/${managedGroup.conversation.id}`, { method: "DELETE" }, adminToken);
await request(`/admin/users/${groupOwner.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
await request(`/admin/users/${groupMember.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
await request(`/admin/users/${forcedUser.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);
await request(`/admin/users/${lateUser.user.id}/restriction`, {
  method: "PATCH",
  body: JSON.stringify({ restricted: true }),
}, adminToken);

const audit = await request(`/admin/audit?target=${target.id}&page=1&pageSize=50`, {}, adminToken);
assert(audit.logs.some((entry) => entry.targetId === target.id));
assert(audit.logs.some((entry) =>
  entry.action === "user.suspended" && entry.details?.reason === "后台封禁功能回归测试"));
assert(audit.logs.some((entry) =>
  entry.action === "user.password.reset" &&
  entry.details?.reason === "用户申请管理员协助重置密码"));
const roleAudit = await request(
  `/admin/audit?target=${groupOwner.user.id}&action=admin.&page=1&pageSize=20`,
  {},
  adminToken,
);
assert(roleAudit.logs.some((entry) =>
  entry.action === "admin.created" && entry.details?.reason === "管理员设置接口回归测试"));
assert(roleAudit.logs.some((entry) =>
  entry.action === "admin.permissions.updated" &&
  entry.details?.reason === "管理员权限限制回归测试"));
assert(roleAudit.logs.some((entry) =>
  entry.action === "admin.removed" && entry.details?.reason === "管理员移除接口回归测试完成"));

const changedAdminPassword = `${adminPassword}#2`;
await request("/admin/auth/password", {
  method: "POST",
  body: JSON.stringify({
    oldPassword: adminPassword,
    newPassword: changedAdminPassword,
    confirmPassword: changedAdminPassword,
  }),
}, adminToken);
const changedAdminLogin = await request("/admin/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: adminUsername, password: changedAdminPassword }),
});
adminToken = changedAdminLogin.accessToken;
await request("/admin/auth/password", {
  method: "POST",
  body: JSON.stringify({
    oldPassword: changedAdminPassword,
    newPassword: adminPassword,
    confirmPassword: adminPassword,
  }),
}, adminToken);
await request("/admin/auth/logout", { method: "POST" }, adminToken);

let loginLimited = false;
for (let attempt = 0; attempt < 10; attempt += 1) {
  const response = await fetch(`${base}/api/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: `missing_admin_${suffix}`,
      password: "definitely-wrong-password",
    }),
  });
  if (response.status === 429) {
    const payload = await response.json();
    assert.equal(payload.code, "RATE_LIMITED");
    assert(Number(response.headers.get("retry-after")) > 0);
    loginLimited = true;
    break;
  }
  assert.equal(response.status, 401);
}
assert(loginLimited, "管理员登录接口没有触发账号维度限流");

console.log(JSON.stringify({
  ok: true,
  dashboard,
  targetUserId: target.id,
  auditedActions: audit.logs.length,
  groupsChecked: groups.groups.length,
  managedGroupId: managedGroup.conversation.id,
}, null, 2));
