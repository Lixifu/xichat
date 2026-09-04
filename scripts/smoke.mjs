import assert from "node:assert/strict";

const base = (process.argv[2] || "http://127.0.0.1").replace(/\/$/, "");
const suffix = `${Date.now()}`.slice(-8);

async function request(path, options = {}, token) {
  const response = await fetch(`${base}/api${path}`, {
    ...options,
    headers: {
      ...(options.body && typeof options.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

function waitFor(ws, type, timeout = 7000, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), timeout);
    const listener = (event) => {
      const packet = JSON.parse(event.data);
      if (packet.type !== type || !predicate(packet)) return;
      clearTimeout(timer);
      ws.removeEventListener("message", listener);
      resolve(packet);
    };
    ws.addEventListener("message", listener);
  });
}

async function openSocket(token) {
  const wsBase = base.replace(/^http/, "ws");
  const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(token)}`);
  const auth = waitFor(ws, "auth.ok");
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await auth;
  return ws;
}

const health = await request("/health");
assert.equal(health.status, "ok");

const alice = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `alice_${suffix}`, password: "Secur3-pass!" }),
});
const bob = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `bob_${suffix}`, password: "Secur3-pass!" }),
});
const charlie = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `charlie_${suffix}`, password: "Secur3-pass!" }),
});
const dave = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({ username: `dave_${suffix}`, password: "Secur3-pass!" }),
});

const users = await request("/users", {}, alice.accessToken);
assert(users.users.some((user) => user.id === bob.user.id));

const profileImageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const profileImage = await request("/uploads/presign", {
  method: "POST",
  body: JSON.stringify({
    fileName: "profile.png",
    mimeType: "image/png",
    size: profileImageBytes.byteLength,
  }),
}, alice.accessToken);
const profileImageResponse = await fetch(`${base}${profileImage.uploadUrl}`, {
  method: "PUT",
  headers: { "Content-Type": "image/png" },
  body: profileImageBytes,
});
assert.equal(profileImageResponse.status, 200, await profileImageResponse.text());

const updatedUsername = `alicep_${suffix}`;
const updatedProfile = await request("/profile", {
  method: "PATCH",
  body: JSON.stringify({
    username: updatedUsername,
    bio: "XiChat profile smoke test",
    avatarUrl: profileImage.url,
    backgroundUrl: profileImage.url,
  }),
}, alice.accessToken);
assert.equal(updatedProfile.user.username, updatedUsername);
assert.equal(updatedProfile.user.bio, "XiChat profile smoke test");
assert.equal(updatedProfile.user.backgroundUrl, profileImage.url);
alice.accessToken = updatedProfile.accessToken;
alice.user = updatedProfile.user;

const publicProfile = await request(`/users/${alice.user.id}`, {}, bob.accessToken);
assert.equal(publicProfile.user.username, updatedUsername);
assert.equal(publicProfile.user.avatarUrl, profileImage.url);

const createdMoment = await request("/moments", {
  method: "POST",
  body: JSON.stringify({ content: "全员动态 smoke test", imageUrls: [profileImage.url] }),
}, alice.accessToken);
assert.equal(createdMoment.moment.author.id, alice.user.id);
assert.deepEqual(createdMoment.moment.imageUrls, [profileImage.url]);

const globalMoments = await request("/moments?limit=20", {}, charlie.accessToken);
assert(globalMoments.moments.some((moment) => moment.id === createdMoment.moment.id));

const likedMoment = await request(`/moments/${createdMoment.moment.id}/likes`, {
  method: "POST",
}, bob.accessToken);
assert.equal(likedMoment.liked, true);
assert.equal(likedMoment.likeCount, 1);

const createdComment = await request(`/moments/${createdMoment.moment.id}/comments`, {
  method: "POST",
  body: JSON.stringify({ content: "这是一条公开评价" }),
}, charlie.accessToken);
assert.equal(createdComment.comment.content, "这是一条公开评价");

const momentComments = await request(`/moments/${createdMoment.moment.id}/comments`, {}, alice.accessToken);
assert(momentComments.comments.some((comment) => comment.id === createdComment.comment.id));

const momentWithSocialState = await request("/moments?limit=20", {}, bob.accessToken);
const socialMoment = momentWithSocialState.moments.find((moment) => moment.id === createdMoment.moment.id);
assert.equal(socialMoment.likeCount, 1);
assert.equal(socialMoment.commentCount, 1);
assert.equal(socialMoment.likedByMe, true);

await request(`/moments/${createdMoment.moment.id}/comments/${createdComment.comment.id}`, {
  method: "DELETE",
}, charlie.accessToken);
const unlikedMoment = await request(`/moments/${createdMoment.moment.id}/likes`, {
  method: "DELETE",
}, bob.accessToken);
assert.equal(unlikedMoment.liked, false);
assert.equal(unlikedMoment.likeCount, 0);

const editOtherMoment = await fetch(`${base}/api/moments/${createdMoment.moment.id}`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${bob.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ content: "不应修改成功", imageUrls: [] }),
});
assert.equal(editOtherMoment.status, 404);

const editedMoment = await request(`/moments/${createdMoment.moment.id}`, {
  method: "PATCH",
  body: JSON.stringify({ content: "全员动态已修改", imageUrls: [profileImage.url] }),
}, alice.accessToken);
assert.equal(editedMoment.moment.content, "全员动态已修改");
assert.equal(editedMoment.moment.edited, true);

const deleteOtherMoment = await fetch(`${base}/api/moments/${createdMoment.moment.id}`, {
  method: "DELETE",
  headers: { Authorization: `Bearer ${bob.accessToken}` },
});
assert.equal(deleteOtherMoment.status, 404);

await request(`/moments/${createdMoment.moment.id}`, { method: "DELETE" }, alice.accessToken);
const momentsAfterDelete = await request("/moments?limit=20", {}, charlie.accessToken);
assert(!momentsAfterDelete.moments.some((moment) => moment.id === createdMoment.moment.id));

await request("/auth/password", {
  method: "POST",
  body: JSON.stringify({ oldPassword: "Secur3-pass!", newPassword: "N3w-secure-pass!", confirmPassword: "N3w-secure-pass!" }),
}, alice.accessToken);

const oldPasswordLogin = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: updatedUsername, password: "Secur3-pass!" }),
});
assert.equal(oldPasswordLogin.status, 401);
const relogin = await request("/auth/login", {
  method: "POST",
  body: JSON.stringify({ username: updatedUsername, password: "N3w-secure-pass!" }),
});
alice.accessToken = relogin.accessToken;

const nonFriendDirect = await fetch(`${base}/api/conversations`, {
  method: "POST",
  headers: { Authorization: `Bearer ${alice.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ type: "direct", memberIds: [bob.user.id] }),
});
assert.equal(nonFriendDirect.status, 403);

await request("/friends", {
  method: "POST",
  body: JSON.stringify({ friendId: bob.user.id }),
}, alice.accessToken);
const bobRequests = await request("/requests", {}, bob.accessToken);
assert(bobRequests.friendRequests.some((item) => item.id === alice.user.id));
await request(`/friends/${alice.user.id}/accept`, { method: "POST" }, bob.accessToken);
const aliceFriends = await request("/friends", {}, alice.accessToken);
assert(aliceFriends.friends.some((item) => item.id === bob.user.id && item.friendshipStatus === "accepted"));

const direct = await request("/conversations", {
  method: "POST",
  body: JSON.stringify({ type: "direct", memberIds: [bob.user.id] }),
}, alice.accessToken);
assert(direct.conversation.id > 0);

const nonFriendGroup = await fetch(`${base}/api/conversations`, {
  method: "POST",
  headers: { Authorization: `Bearer ${alice.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ type: "group", name: "不应创建", memberIds: [charlie.user.id] }),
});
assert.equal(nonFriendGroup.status, 403);

const group = await request("/conversations", {
  method: "POST",
  body: JSON.stringify({ type: "group", name: `测试群 ${suffix}`, memberIds: [bob.user.id] }),
}, alice.accessToken);
assert(group.conversation.id > direct.conversation.id);

const ownerGroupDetails = await request(`/conversations/${group.conversation.id}/details`, {}, alice.accessToken);
const memberGroupDetails = await request(`/conversations/${group.conversation.id}/details`, {}, bob.accessToken);
assert.equal(ownerGroupDetails.group.currentUserRole, "owner");
assert.equal(memberGroupDetails.group.currentUserRole, "member");

await request(`/conversations/${group.conversation.id}/members/${bob.user.id}/role`, {
  method: "PATCH",
  body: JSON.stringify({ role: "admin" }),
}, alice.accessToken);
const adminGroupDetails = await request(`/conversations/${group.conversation.id}/details`, {}, bob.accessToken);
assert.equal(adminGroupDetails.group.currentUserRole, "admin");

const updatedGroupName = `管理测试群 ${suffix}`;
const updatedGroup = await request(`/conversations/${group.conversation.id}`, {
  method: "PATCH",
  body: JSON.stringify({
    name: updatedGroupName,
    description: "管理员可编辑群聊资料",
    avatarUrl: profileImage.url,
    backgroundUrl: profileImage.url,
  }),
}, bob.accessToken);
assert.equal(updatedGroup.group.name, updatedGroupName);
assert.equal(updatedGroup.group.description, "管理员可编辑群聊资料");

const forbiddenRoleChange = await fetch(`${base}/api/conversations/${group.conversation.id}/members/${bob.user.id}/role`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${bob.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ role: "member" }),
});
assert.equal(forbiddenRoleChange.status, 403);
await request(`/conversations/${group.conversation.id}/members/${bob.user.id}/role`, {
  method: "PATCH",
  body: JSON.stringify({ role: "member" }),
}, alice.accessToken);

const groupList = await request("/conversations", {}, bob.accessToken);
const listedGroup = groupList.conversations.find((conversation) => conversation.id === group.conversation.id);
assert.equal(listedGroup.name, updatedGroupName);
assert.equal(listedGroup.avatarUrl, profileImage.url);
assert.equal(listedGroup.currentUserRole, "member");
assert.equal(listedGroup.peerId, undefined);

const aliceWs = await openSocket(alice.accessToken);
const bobWs = await openSocket(bob.accessToken);
const bobOnlineProfile = await request(`/users/${bob.user.id}`, {}, alice.accessToken);
assert.equal(bobOnlineProfile.user.online, true);
const onlineDirectory = await request("/users", {}, alice.accessToken);
assert.equal(onlineDirectory.users.find((user) => user.id === bob.user.id)?.online, true);
const requestId = crypto.randomUUID();
const ackPromise = waitFor(aliceWs, "message.ack", 7000, (packet) => packet.requestId === requestId);
const incomingPromise = waitFor(bobWs, "message.new", 7000, (packet) => packet.data?.clientRequestId === requestId);
aliceWs.send(JSON.stringify({
  type: "message.send",
  requestId,
  data: { conversationId: direct.conversation.id, content: "你好，XiChat！", messageType: "text", metadata: {} },
}));
const [ack, incoming] = await Promise.all([ackPromise, incomingPromise]);
assert.equal(ack.requestId, requestId);
assert.equal(incoming.data.content, "你好，XiChat！");
assert(!Number.isNaN(Date.parse(ack.data.createdAt)), `Invalid ack timestamp: ${ack.data.createdAt}`);
assert(!Number.isNaN(Date.parse(incoming.data.createdAt)), `Invalid message timestamp: ${incoming.data.createdAt}`);
const forbiddenDirectRecall = await fetch(`${base}/api/messages/${ack.data.messageId}/recall`, {
  method: "POST",
  headers: { Authorization: `Bearer ${bob.accessToken}` },
});
assert.equal(forbiddenDirectRecall.status, 403);
assert.equal((await forbiddenDirectRecall.json()).code, "MESSAGE_RECALL_FORBIDDEN");

const groupRequestId = crypto.randomUUID();
const groupAckPromise = waitFor(bobWs, "message.ack", 7000, (packet) => packet.requestId === groupRequestId);
const groupIncomingPromise = waitFor(aliceWs, "message.new", 7000, (packet) => packet.data?.clientRequestId === groupRequestId);
bobWs.send(JSON.stringify({
  type: "message.send",
  requestId: groupRequestId,
  data: { conversationId: group.conversation.id, content: "普通成员也可以在群内发言", messageType: "text", metadata: {} },
}));
const [groupAck, groupIncoming] = await Promise.all([groupAckPromise, groupIncomingPromise]);
assert.equal(groupAck.requestId, groupRequestId);
assert.equal(groupIncoming.data.content, "普通成员也可以在群内发言");

const crossConversationQuoteId = crypto.randomUUID();
const crossConversationQuoteError = waitFor(aliceWs, "message.error", 7000, (packet) => packet.requestId === crossConversationQuoteId);
aliceWs.send(JSON.stringify({
  type: "message.send",
  requestId: crossConversationQuoteId,
  data: {
    conversationId: group.conversation.id,
    content: "跨会话伪造引用",
    messageType: "text",
    metadata: { quote: { messageId: ack.data.messageId, senderName: "伪造用户", content: "伪造内容" } },
  },
}));
assert.match((await crossConversationQuoteError).data.error, /引用消息无效/);

await request(`/conversations/${group.conversation.id}/invitations`, {
  method: "POST",
  body: JSON.stringify({ inviteeId: charlie.user.id }),
}, bob.accessToken);
const duplicateInvitation = await fetch(`${base}/api/conversations/${group.conversation.id}/invitations`, {
  method: "POST",
  headers: { Authorization: `Bearer ${alice.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ inviteeId: charlie.user.id }),
});
assert.equal(duplicateInvitation.status, 409);
assert.equal((await duplicateInvitation.json()).code, "GROUP_INVITATION_CONFLICT");
const charlieRequests = await request("/requests", {}, charlie.accessToken);
const charlieGroupInvite = charlieRequests.groupInvitations.find((item) => item.conversationId === group.conversation.id);
assert(charlieGroupInvite);
assert.equal(charlieGroupInvite.inviterId, bob.user.id);
await request(`/group-invitations/${charlieGroupInvite.id}/accept`, { method: "POST" }, charlie.accessToken);
const charlieDetails = await request(`/conversations/${group.conversation.id}/details`, {}, charlie.accessToken);
assert.equal(charlieDetails.group.currentUserRole, "member");
const charlieWs = await openSocket(charlie.accessToken);
const forbiddenMemberRecall = await fetch(`${base}/api/messages/${groupAck.data.messageId}/recall`, {
  method: "POST",
  headers: { Authorization: `Bearer ${charlie.accessToken}` },
});
assert.equal(forbiddenMemberRecall.status, 403);
assert.equal((await forbiddenMemberRecall.json()).code, "MESSAGE_RECALL_FORBIDDEN");

await request(`/conversations/${group.conversation.id}/invitations`, {
  method: "POST",
  body: JSON.stringify({ inviteeId: dave.user.id }),
}, charlie.accessToken);
const daveRequests = await request("/requests", {}, dave.accessToken);
const daveGroupInvite = daveRequests.groupInvitations.find((item) => item.conversationId === group.conversation.id);
assert(daveGroupInvite);
await request(`/group-invitations/${daveGroupInvite.id}/accept`, { method: "POST" }, dave.accessToken);
const daveWs = await openSocket(dave.accessToken);
const charlieLeftEvent = waitFor(charlieWs, "conversation.left", 7000, (packet) => packet.data?.conversationId === group.conversation.id);
await request(`/conversations/${group.conversation.id}/members/me`, { method: "DELETE" }, charlie.accessToken);
assert.equal((await charlieLeftEvent).data.userId, charlie.user.id);
const charlieAfterLeave = await fetch(`${base}/api/conversations/${group.conversation.id}/details`, {
  headers: { Authorization: `Bearer ${charlie.accessToken}` },
});
assert.equal(charlieAfterLeave.status, 404);

await request(`/conversations/${group.conversation.id}/members/${bob.user.id}/role`, {
  method: "PATCH",
  body: JSON.stringify({ role: "admin" }),
}, alice.accessToken);
const daveKickedEvent = waitFor(daveWs, "conversation.kicked", 7000, (packet) => packet.data?.conversationId === group.conversation.id);
await request(`/conversations/${group.conversation.id}/members/${dave.user.id}`, { method: "DELETE" }, bob.accessToken);
assert.equal((await daveKickedEvent).data.userId, dave.user.id);
const daveAfterKick = await fetch(`${base}/api/conversations/${group.conversation.id}/details`, {
  headers: { Authorization: `Bearer ${dave.accessToken}` },
});
assert.equal(daveAfterKick.status, 404);

const moderatedRequestId = crypto.randomUUID();
const moderatedAckPromise = waitFor(aliceWs, "message.ack", 7000, (packet) => packet.requestId === moderatedRequestId);
const moderatedIncomingPromise = waitFor(bobWs, "message.new", 7000, (packet) => packet.data?.clientRequestId === moderatedRequestId);
aliceWs.send(JSON.stringify({
  type: "message.send",
  requestId: moderatedRequestId,
  data: { conversationId: group.conversation.id, content: "管理员撤回测试", messageType: "text", metadata: {} },
}));
const [moderatedAck] = await Promise.all([moderatedAckPromise, moderatedIncomingPromise]);
const moderatedAliceEvent = waitFor(aliceWs, "message.recalled", 7000, (packet) => packet.data?.messageId === moderatedAck.data.messageId);
const moderatedBobEvent = waitFor(bobWs, "message.recalled", 7000, (packet) => packet.data?.messageId === moderatedAck.data.messageId);
const moderatedRecall = await request(`/messages/${moderatedAck.data.messageId}/recall`, { method: "POST" }, bob.accessToken);
assert.match(moderatedRecall.content, /以管理员身份撤回了/);
const [moderatedForAlice, moderatedForBob] = await Promise.all([moderatedAliceEvent, moderatedBobEvent]);
assert.equal(moderatedForAlice.data.content, moderatedRecall.content);
assert.equal(moderatedForBob.data.messageId, moderatedAck.data.messageId);

const recallRequestId = crypto.randomUUID();
const recallAckPromise = waitFor(aliceWs, "message.ack", 7000, (packet) => packet.requestId === recallRequestId);
const recallIncomingPromise = waitFor(bobWs, "message.new", 7000, (packet) => packet.data?.clientRequestId === recallRequestId);
aliceWs.send(JSON.stringify({
  type: "message.send",
  requestId: recallRequestId,
  data: {
    conversationId: direct.conversation.id,
    content: "这条消息将被撤回",
    messageType: "text",
    metadata: { auditMarker: "preserve-after-recall" },
  },
}));
const [recallAck] = await Promise.all([recallAckPromise, recallIncomingPromise]);
const aliceRecallEvent = waitFor(aliceWs, "message.recalled", 7000, (packet) => packet.data?.messageId === recallAck.data.messageId);
const bobRecallEvent = waitFor(bobWs, "message.recalled", 7000, (packet) => packet.data?.messageId === recallAck.data.messageId);
await request(`/messages/${recallAck.data.messageId}/recall`, { method: "POST" }, alice.accessToken);
const [recalledForAlice, recalledForBob] = await Promise.all([aliceRecallEvent, bobRecallEvent]);
assert.match(recalledForAlice.data.content, /撤回了一条消息/);
assert.equal(recalledForBob.data.messageId, recallAck.data.messageId);

for (let index = 1; index <= 31; index += 1) {
  const pageRequestId = crypto.randomUUID();
  const pageAckPromise = waitFor(aliceWs, "message.ack", 7000, (packet) => packet.requestId === pageRequestId);
  aliceWs.send(JSON.stringify({
    type: "message.send",
    requestId: pageRequestId,
    data: {
      conversationId: direct.conversation.id,
      content: `分页测试消息 ${index}`,
      messageType: "text",
      metadata: index === 31 ? {
        quote: {
          messageId: ack.data.messageId,
          senderId: bob.user.id,
          senderName: "伪造用户",
          content: "伪造引用内容",
          messageType: "file",
        },
      } : {},
    },
  }));
  const pageAck = await pageAckPromise;
  assert.equal(pageAck.requestId, pageRequestId);
}

const history = await request(`/conversations/${direct.conversation.id}/messages?limit=30`, {}, bob.accessToken);
assert.equal(history.messages.length, 30);
assert.equal(history.hasMore, true);
assert(history.messages.every((message) => !Number.isNaN(Date.parse(message.createdAt))));
const quoted = history.messages.find((message) => message.content === "分页测试消息 31");
assert.equal(quoted.metadata.quote.content, "你好，XiChat！");
assert.equal(quoted.metadata.quote.senderId, alice.user.id);
assert.equal(quoted.metadata.quote.senderName, alice.user.username);
assert.equal(quoted.metadata.quote.messageType, "text");
const olderHistory = await request(`/conversations/${direct.conversation.id}/messages?before=${history.messages[0].id}&limit=30`, {}, bob.accessToken);
assert(olderHistory.messages.some((message) => message.content === "你好，XiChat！"));
const oldestHistory = await request(`/conversations/${direct.conversation.id}/messages?before=${olderHistory.messages[0].id}&limit=30`, {}, bob.accessToken);
const recalledHistoryMessage = [...history.messages, ...olderHistory.messages, ...oldestHistory.messages].find((message) => message.id === recallAck.data.messageId);
assert.equal(recalledHistoryMessage?.recalled, true);
assert.equal(recalledHistoryMessage?.messageType, "system");
assert.match(recalledHistoryMessage?.content, /撤回了一条消息/);
assert.deepEqual(recalledHistoryMessage?.metadata, { recalled: true });

for (let index = 1; index <= 25; index += 1) {
  const rateRequestId = crypto.randomUUID();
  const rateAck = waitFor(aliceWs, "message.ack", 7000, (packet) => packet.requestId === rateRequestId);
  aliceWs.send(JSON.stringify({
    type: "message.send",
    requestId: rateRequestId,
    data: {
      conversationId: direct.conversation.id,
      content: `限流边界消息 ${index}`,
      messageType: "text",
      metadata: {},
    },
  }));
  await rateAck;
}
const limitedMessageRequestId = crypto.randomUUID();
const limitedMessageError = waitFor(aliceWs, "message.error", 7000, (packet) => packet.requestId === limitedMessageRequestId);
aliceWs.send(JSON.stringify({
  type: "message.send",
  requestId: limitedMessageRequestId,
  data: {
    conversationId: direct.conversation.id,
    content: "这条消息应被限流",
    messageType: "text",
    metadata: {},
  },
}));
assert.match((await limitedMessageError).data.error, /发送过于频繁/);

const uploadBody = "XiChat upload smoke test";
const upload = await request("/uploads/presign", {
  method: "POST",
  body: JSON.stringify({
    fileName: "smoke.txt",
    mimeType: "text/plain",
    size: new TextEncoder().encode(uploadBody).byteLength,
  }),
}, alice.accessToken);
const uploadResponse = await fetch(`${base}${upload.uploadUrl}`, {
  method: "PUT",
  headers: { "Content-Type": "text/plain" },
  body: uploadBody,
});
assert.equal(uploadResponse.status, 200, await uploadResponse.text());
const downloaded = await fetch(`${base}${upload.url}`);
assert.equal(downloaded.status, 200);
assert.equal(await downloaded.text(), uploadBody);

const forbiddenDissolve = await fetch(`${base}/api/conversations/${group.conversation.id}`, {
  method: "DELETE",
  headers: { Authorization: `Bearer ${bob.accessToken}` },
});
assert.equal(forbiddenDissolve.status, 403);

for (let index = 0; index < 19; index += 1) {
  await request("/friends", {
    method: "POST",
    body: JSON.stringify({ friendId: bob.user.id }),
  }, alice.accessToken);
}
const limitedFriendRequest = await fetch(`${base}/api/friends`, {
  method: "POST",
  headers: { Authorization: `Bearer ${alice.accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ friendId: bob.user.id }),
});
assert.equal(limitedFriendRequest.status, 429);
const limitedFriendPayload = await limitedFriendRequest.json();
assert.equal(limitedFriendPayload.code, "RATE_LIMITED");
assert(limitedFriendPayload.retryAfter > 0);
assert(Number(limitedFriendRequest.headers.get("retry-after")) > 0);

await request(`/friends/${bob.user.id}`, { method: "DELETE" }, alice.accessToken);
const friendsAfterDelete = await request("/friends", {}, alice.accessToken);
assert(!friendsAfterDelete.friends.some((item) => item.id === bob.user.id));

const aliceDeletedPromise = waitFor(aliceWs, "conversation.deleted", 7000, (packet) => packet.data?.conversationId === group.conversation.id);
const bobDeletedPromise = waitFor(bobWs, "conversation.deleted", 7000, (packet) => packet.data?.conversationId === group.conversation.id);
const dissolved = await request(`/conversations/${group.conversation.id}`, { method: "DELETE" }, alice.accessToken);
assert.equal(dissolved.ok, true);
await Promise.all([aliceDeletedPromise, bobDeletedPromise]);

const deletedDetails = await fetch(`${base}/api/conversations/${group.conversation.id}/details`, {
  headers: { Authorization: `Bearer ${bob.accessToken}` },
});
assert.equal(deletedDetails.status, 404);

aliceWs.close();
bobWs.close();
charlieWs.close();
daveWs.close();

console.log(JSON.stringify({
  ok: true,
  health: health.service,
  users: [alice.user.username, bob.user.username],
  directConversationId: direct.conversation.id,
  groupConversationId: group.conversation.id,
  messageId: ack.data.messageId,
  recalledMessageId: recallAck.data.messageId,
  uploadUrl: upload.url,
}, null, 2));
