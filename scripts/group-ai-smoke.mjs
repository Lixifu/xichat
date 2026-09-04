import assert from "node:assert/strict";

const [baseArg = "http://127.0.0.1", adminUsername, adminPassword] =
  process.argv.slice(2);
const base = baseArg.replace(/\/$/, "");
const suffix = `${Date.now()}`.slice(-9);

if (!adminUsername || !adminPassword) {
  throw new Error(
    "Usage: node scripts/group-ai-smoke.mjs <base> <admin> <admin-password>",
  );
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
  if (!response.ok) {
    throw new Error(`${path}: ${response.status} ${JSON.stringify(payload)}`);
  }
  return payload;
}

function collector(socket) {
  const packets = [];
  const waiters = [];
  socket.addEventListener("message", (event) => {
    const packet = JSON.parse(event.data);
    packets.push(packet);
    for (const waiter of [...waiters]) {
      if (waiter.type !== packet.type || !waiter.predicate(packet)) continue;
      clearTimeout(waiter.timer);
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(packet);
    }
  });
  return {
    packets,
    wait(type, predicate = () => true, timeout = 12_000) {
      const existing = packets.find(
        (packet) => packet.type === type && predicate(packet),
      );
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = { type, predicate, resolve, reject };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for ${type}`));
        }, timeout);
        waiters.push(waiter);
      });
    },
  };
}

async function openSocket(token) {
  const socket = new WebSocket(
    `${base.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`,
  );
  const events = collector(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  await events.wait("auth.ok");
  return { socket, events };
}

async function waitUntil(predicate, timeout = 12_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function sendText(socket, events, conversationId, content, metadata = {}) {
  const requestId = crypto.randomUUID();
  const ack = events.wait(
    "message.ack",
    (packet) => packet.requestId === requestId,
  );
  socket.send(JSON.stringify({
    type: "message.send",
    requestId,
    data: { conversationId, content, messageType: "text", metadata },
  }));
  return ack;
}

const adminLogin = await request("/admin/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: adminUsername, password: adminPassword }),
});
const adminToken = adminLogin.accessToken;
const providers = await request("/admin/ai/providers", {}, adminToken);
assert(
  providers.providers.some((provider) => provider.enabled),
  "Configure an enabled AI provider before running group AI smoke",
);

const alice = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({
    username: `gai_alice_${suffix}`,
    password: "Secur3-pass!",
  }),
});
const bob = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({
    username: `gai_bob_${suffix}`,
    password: "Secur3-pass!",
  }),
});

await request("/friends", {
  method: "POST",
  body: JSON.stringify({ friendId: bob.user.id }),
}, alice.accessToken);
await request(`/friends/${alice.user.id}/accept`, {
  method: "POST",
}, bob.accessToken);

const direct = await request("/conversations", {
  method: "POST",
  body: JSON.stringify({ type: "direct", memberIds: [bob.user.id] }),
}, alice.accessToken);
await request(`/admin/groups/${direct.conversation.id}/ai-character`, {
  method: "PUT",
  body: JSON.stringify({
    name: "小希",
    description: "不应被创建",
    systemPrompt: "不应被创建",
    contextMessageCount: 30,
    enabled: true,
    reason: "verify direct conversation rejection",
  }),
}, adminToken, 404);

const group = await request("/conversations", {
  method: "POST",
  body: JSON.stringify({
    type: "group",
    name: `群 AI smoke ${suffix}`,
    memberIds: [bob.user.id],
  }),
}, alice.accessToken);
const groupId = group.conversation.id;

await request(`/admin/groups/${groupId}/ai-character`, {
  method: "PUT",
  body: JSON.stringify({
    name: "XiaoXi",
    description: "用于自动化测试的群聊 AI",
    avatarUrl: "",
    backgroundUrl: "",
    systemPrompt: "请简短、友好地回复群成员。",
    contextMessageCount: 30,
    enabled: true,
    reason: "configure group AI smoke character",
  }),
}, adminToken);

const details = await request(
  `/conversations/${groupId}/details`,
  {},
  bob.accessToken,
);
const aiMember = details.members.find((member) => member.memberType === "ai");
assert(aiMember, "Enabled group AI must appear in members");
assert.equal(aiMember.role, "ai");
const card = await request(
  `/conversations/${groupId}/ai-character`,
  {},
  bob.accessToken,
);
assert.equal(card.character.name, "XiaoXi");
assert.equal("systemPrompt" in card.character, false);

const aliceLive = await openSocket(alice.accessToken);
const bobLive = await openSocket(bob.accessToken);
const queued = aliceLive.events.wait(
  "group_ai.queued",
  (packet) => Number(packet.data.conversationId) === groupId,
);
const aliceThinking = aliceLive.events.wait(
  "group_ai.thinking.start",
  (packet) => Number(packet.data.conversationId) === groupId,
);
const bobThinking = bobLive.events.wait(
  "group_ai.thinking.start",
  (packet) => Number(packet.data.conversationId) === groupId,
);
const aiReply = bobLive.events.wait(
  "message.new",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    packet.data.senderType === "ai",
);
const thinkingStopped = bobLive.events.wait(
  "group_ai.thinking.stop",
  (packet) => Number(packet.data.conversationId) === groupId,
);

await sendText(
  aliceLive.socket,
  aliceLive.events,
  groupId,
  "xiaoxi，请和大家打个招呼",
);
await queued;
await Promise.all([aliceThinking, bobThinking]);
const reply = await aiReply;
await thinkingStopped;
assert.equal(reply.data.senderType, "ai");
assert.equal(reply.data.senderName, "XiaoXi");
assert.equal(Number(reply.data.groupAiCharacterId), aiMember.id);

const adminJobs = await request(
  "/admin/ai/jobs?page=1&pageSize=100",
  {},
  adminToken,
);
const groupJob = adminJobs.jobs.find(
  (job) => job.jobType === "group" && Number(job.conversationId) === groupId,
);
assert(groupJob, "Admin AI job list must include group generation jobs");
const adminJobDetail = await request(
  `/admin/ai/jobs/${groupJob.id}?type=group`,
  {},
  adminToken,
);
assert.equal(adminJobDetail.job.snapshotAvailable, true);
assert.equal(adminJobDetail.job.jobType, "group");
assert.equal(adminJobDetail.job.sourceContent, "xiaoxi，请和大家打个招呼");
const storedRequest = JSON.stringify(adminJobDetail.job.requestSnapshot);
assert(storedRequest.includes("请简短、友好地回复群成员。"));
assert(storedRequest.includes("xiaoxi，请和大家打个招呼"));
assert.equal(/api[_-]?key|sk-[a-z0-9]/i.test(storedRequest), false);
await new Promise((resolve) => setTimeout(resolve, 100));
const auditLogs = await request(
  "/admin/audit?page=1&pageSize=20&action=ai.job.details.viewed",
  {},
  adminToken,
);
assert(
  auditLogs.logs.some(
    (log) =>
      log.action === "ai.job.details.viewed" &&
      log.targetType === "group_ai_job" &&
      Number(log.targetId) === Number(groupJob.id),
  ),
  "Viewing a full AI task must be audited",
);

const burstAcks = await Promise.all(
  Array.from({ length: 5 }, (_, index) =>
    sendText(
      aliceLive.socket,
      aliceLive.events,
      groupId,
      `XiaoXi，队列测试 ${index + 1}`,
    )),
);
const burstTriggerIds = burstAcks.map((packet) => Number(packet.data.messageId));
await waitUntil(() => {
  const decided = new Set(
    aliceLive.events.packets
      .filter((packet) =>
        (packet.type === "group_ai.queued" || packet.type === "group_ai.rejected") &&
        burstTriggerIds.includes(Number(packet.data.triggerMessageId)))
      .map((packet) => Number(packet.data.triggerMessageId)),
  );
  return decided.size === burstTriggerIds.length;
});
const burstQueuedIds = new Set(
  aliceLive.events.packets
    .filter((packet) =>
      packet.type === "group_ai.queued" &&
      burstTriggerIds.includes(Number(packet.data.triggerMessageId)))
    .map((packet) => Number(packet.data.triggerMessageId)),
);
const burstRejectedIds = new Set(
  aliceLive.events.packets
    .filter((packet) =>
      packet.type === "group_ai.rejected" &&
      burstTriggerIds.includes(Number(packet.data.triggerMessageId)))
    .map((packet) => Number(packet.data.triggerMessageId)),
);
assert(burstQueuedIds.size <= 4, "A group may have one running and at most three waiting jobs");
assert(burstRejectedIds.size >= 1, "A five-message burst must reject at least one group AI trigger");
for (const triggerMessageId of burstQueuedIds) {
  await aliceLive.events.wait(
    "message.new",
    (packet) =>
      packet.data.senderType === "ai" &&
      Number(packet.data.metadata?.triggerMessageId) === triggerMessageId,
    20_000,
  );
}
let activeGroupJobs = 0;
for (const packet of aliceLive.events.packets.filter(
  (entry) =>
    (entry.type === "group_ai.thinking.start" ||
      entry.type === "group_ai.thinking.stop") &&
    burstQueuedIds.has(Number(entry.data.triggerMessageId)),
)) {
  activeGroupJobs += packet.type.endsWith(".start") ? 1 : -1;
  assert(activeGroupJobs <= 1, "Group AI jobs must run serially");
  assert(activeGroupJobs >= 0, "Thinking stop must follow thinking start");
}
assert.equal(activeGroupJobs, 0);

const quotedMessage = aliceLive.events.wait(
  "message.new",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    packet.data.content === "引用群 AI 的回复",
);
await sendText(
  bobLive.socket,
  bobLive.events,
  groupId,
  "引用群 AI 的回复",
  {
    quote: {
      messageId: Number(reply.data.id),
      senderId: -1,
      senderName: "伪造名字",
      content: "伪造内容",
      messageType: "text",
    },
  },
);
const normalizedQuote = await quotedMessage;
assert.equal(normalizedQuote.data.metadata.quote.senderType, "ai");
assert.equal(normalizedQuote.data.metadata.quote.senderName, "XiaoXi");
assert.notEqual(normalizedQuote.data.metadata.quote.content, "伪造内容");

const history = await request(
  `/conversations/${groupId}/messages?limit=30`,
  {},
  alice.accessToken,
);
const persisted = history.messages.find(
  (message) => message.senderType === "ai",
);
assert(persisted, "AI reply must be persisted in normal group history");
assert.equal(persisted.senderName, "XiaoXi");
await request("/reports", {
  method: "POST",
  body: JSON.stringify({
    targetType: "message",
    targetId: persisted.id,
    reason: "群 AI 回复自动化举报测试",
  }),
}, bob.accessToken);
await request(`/messages/${persisted.id}/recall`, {
  method: "POST",
}, alice.accessToken);
const recalledHistory = await request(
  `/conversations/${groupId}/messages?limit=30`,
  {},
  bob.accessToken,
);
const recalledAi = recalledHistory.messages.find(
  (message) => message.id === persisted.id,
);
assert.equal(recalledAi.senderType, "ai");
assert.equal(recalledAi.recalled, true);

const cancellationAck = await sendText(
  aliceLive.socket,
  aliceLive.events,
  groupId,
  "XiaoXi，这一条会在生成时撤回",
);
const triggerToRecall = Number(cancellationAck.data.messageId);
await aliceLive.events.wait(
  "group_ai.thinking.start",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    Number(packet.data.triggerMessageId) === triggerToRecall,
);
const cancellationStopped = aliceLive.events.wait(
  "group_ai.thinking.stop",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    Number(packet.data.triggerMessageId) === triggerToRecall,
);
await request(`/messages/${triggerToRecall}/recall`, {
  method: "POST",
}, alice.accessToken);
await cancellationStopped;
await new Promise((resolve) => setTimeout(resolve, 700));
const afterCancellation = await request(
  `/conversations/${groupId}/messages?limit=30`,
  {},
  alice.accessToken,
);
assert.equal(
  afterCancellation.messages.some(
    (message) =>
      message.senderType === "ai" &&
      Number(message.metadata?.triggerMessageId) === triggerToRecall,
  ),
  false,
  "Recalling the trigger must prevent the in-flight AI reply from being stored",
);

const disableAck = await sendText(
  aliceLive.socket,
  aliceLive.events,
  groupId,
  "XiaoXi，这一条会在生成时停用角色",
);
const disableTriggerId = Number(disableAck.data.messageId);
await aliceLive.events.wait(
  "group_ai.thinking.start",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    Number(packet.data.triggerMessageId) === disableTriggerId,
);
const disabledWhileRunningStopped = aliceLive.events.wait(
  "group_ai.thinking.stop",
  (packet) =>
    Number(packet.data.conversationId) === groupId &&
    Number(packet.data.triggerMessageId) === disableTriggerId,
);
await request(`/admin/groups/${groupId}/ai-character`, {
  method: "PUT",
  body: JSON.stringify({
    name: "XiaoXi",
    description: "用于自动化测试的群聊 AI",
    avatarUrl: "",
    backgroundUrl: "",
    systemPrompt: "请简短、友好地回复群成员。",
    contextMessageCount: 30,
    enabled: false,
    reason: "verify disabled group AI no longer triggers",
  }),
}, adminToken);
await disabledWhileRunningStopped;
await new Promise((resolve) => setTimeout(resolve, 700));
const afterDisableCancellation = await request(
  `/conversations/${groupId}/messages?limit=30`,
  {},
  alice.accessToken,
);
assert.equal(
  afterDisableCancellation.messages.some(
    (message) =>
      message.senderType === "ai" &&
      Number(message.metadata?.triggerMessageId) === disableTriggerId,
  ),
  false,
  "Disabling the character must prevent the in-flight reply from being stored",
);
const disabledDetails = await request(
  `/conversations/${groupId}/details`,
  {},
  bob.accessToken,
);
assert.equal(
  disabledDetails.members.some((member) => member.memberType === "ai"),
  false,
);
const packetCount = aliceLive.events.packets.length;
await sendText(
  aliceLive.socket,
  aliceLive.events,
  groupId,
  "XiaoXi，停用后不应回复",
);
await new Promise((resolve) => setTimeout(resolve, 1400));
assert.equal(
  aliceLive.events.packets
    .slice(packetCount)
    .some((packet) => packet.type.startsWith("group_ai.")),
  false,
);

aliceLive.socket.close();
bobLive.socket.close();
console.log(`group AI smoke passed (conversation ${groupId})`);
