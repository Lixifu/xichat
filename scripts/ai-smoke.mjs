import assert from "node:assert/strict";

const base = (process.argv[2] || "http://127.0.0.1").replace(/\/$/, "");
const adminUsername = process.argv[3] || "";
const adminPassword = process.argv[4] || "";
const suffix = `${Date.now()}`.slice(-9);

async function request(path, options = {}, token) {
  const response = await fetch(`${base}/api${path}`, {
    ...options,
    headers: {
      ...(options.body && typeof options.body === "string"
        ? { "Content-Type": "application/json" }
        : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(`${path}: ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return null;
  return { event, data: JSON.parse(data.join("\n")) };
}

async function streamJob(jobId, token, onEvent = async () => {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(`${base}/api/ai/jobs/${jobId}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (response.status !== 200)
      throw new Error(`AI stream ${jobId}: ${response.status} ${await response.text()}`);
    assert(response.body, "AI stream response has no body");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const parsed = parseSseBlock(block);
        if (!parsed) continue;
        events.push(parsed);
        await onEvent(parsed);
        if (["done", "stopped", "error"].includes(parsed.event)) return events;
      }
      if (done) break;
    }
    throw new Error(`AI job ${jobId} stream ended without a terminal event`);
  } finally {
    clearTimeout(timer);
  }
}

const account = await request("/auth/register", {
  method: "POST",
  body: JSON.stringify({
    username: `ai_smoke_${suffix}`,
    password: "Secur3-ai-smoke!",
  }),
});
const token = account.accessToken;

const status = await request("/ai/status", {}, token);
assert.equal(status.available, true, "Configure and enable an AI provider before running this smoke test");
assert.equal(status.acceptingJobs, true);

const created = await request("/ai/characters", {
  method: "POST",
  body: JSON.stringify({
    name: `Smoke ${suffix}`,
    description: "AI end-to-end smoke character",
    systemPrompt: "You are a concise assistant used for an automated end-to-end test.",
    avatarColor: "#75b6e5",
  }),
}, token);
const characterId = created.character.id;

try {
  const opened = await request(`/ai/characters/${characterId}/conversation`, {
    method: "POST",
  }, token);
  const conversationId = opened.conversation.id;

  const sent = await request(`/ai/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: "Reply with a short streaming smoke-test response." }),
  }, token);
  const firstEvents = await streamJob(sent.job.id, token);
  assert(firstEvents.some((item) => item.event === "delta" || item.event === "snapshot"));
  const firstDone = firstEvents.find((item) => item.event === "done");
  assert(firstDone?.data?.message?.id, "First generation did not persist an assistant message");
  const firstAssistantId = firstDone.data.message.id;

  const firstHistory = await request(
    `/ai/conversations/${conversationId}/messages?limit=100`,
    {},
    token,
  );
  assert(firstHistory.messages.some((message) => message.id === firstAssistantId));
  assert.equal(typeof firstHistory.memorySummary, "string");

  const regenerated = await request(`/ai/messages/${firstAssistantId}/regenerate`, {
    method: "POST",
  }, token);
  const regeneratedEvents = await streamJob(regenerated.job.id, token);
  const regeneratedDone = regeneratedEvents.find((item) => item.event === "done");
  assert(regeneratedDone?.data?.message?.id, "Regeneration did not persist a replacement");
  assert.notEqual(regeneratedDone.data.message.id, firstAssistantId);

  const regeneratedHistory = await request(
    `/ai/conversations/${conversationId}/messages?limit=100`,
    {},
    token,
  );
  assert(!regeneratedHistory.messages.some((message) => message.id === firstAssistantId));
  assert(regeneratedHistory.messages.some(
    (message) => message.id === regeneratedDone.data.message.id,
  ));

  const cancellable = await request(`/ai/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      content: "Generate a response long enough for the cancellation test.",
    }),
  }, token);
  let cancelRequested = false;
  const cancelledEvents = await streamJob(cancellable.job.id, token, async (item) => {
    if (!cancelRequested && ["delta", "snapshot"].includes(item.event)) {
      cancelRequested = true;
      const cancelled = await request(`/ai/jobs/${cancellable.job.id}/cancel`, {
        method: "POST",
      }, token);
      assert(["stopping", "cancelled"].includes(cancelled.status));
    }
  });
  assert.equal(cancelRequested, true, "Mock provider completed before cancellation could be tested");
  assert(cancelledEvents.some((item) => item.event === "stopped"));

  if (adminUsername && adminPassword) {
    const adminLogin = await request("/admin/auth/login", {
      method: "POST",
      body: JSON.stringify({ username: adminUsername, password: adminPassword }),
    });
    const adminJobs = await request(
      "/admin/ai/jobs?page=1&pageSize=100",
      {},
      adminLogin.accessToken,
    );
    const personalJob = adminJobs.jobs.find(
      (job) =>
        job.jobType === "personal" &&
        Number(job.id) === Number(sent.job.id) &&
        Number(job.conversationId) === Number(conversationId),
    );
    assert(personalJob, "Admin AI job list must include personal generation jobs");
    const detail = await request(
      `/admin/ai/jobs/${personalJob.id}?type=personal`,
      {},
      adminLogin.accessToken,
    );
    assert.equal(detail.job.snapshotAvailable, true);
    assert.equal(detail.job.sourceContent, "Reply with a short streaming smoke-test response.");
    const snapshot = JSON.stringify(detail.job.requestSnapshot);
    assert(snapshot.includes("You are a concise assistant used for an automated end-to-end test."));
    assert(snapshot.includes("Reply with a short streaming smoke-test response."));
    assert.equal(/api[_-]?key|sk-[a-z0-9]/i.test(snapshot), false);
  }

  console.log(JSON.stringify({
    ok: true,
    characterId,
    conversationId,
    firstJobId: sent.job.id,
    regeneratedJobId: regenerated.job.id,
    cancelledJobId: cancellable.job.id,
  }, null, 2));
} finally {
  await request(`/ai/characters/${characterId}`, { method: "DELETE" }, token)
    .catch(() => {});
}
