import http from "node:http";

const port = 4010;
const server = http.createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw || "{}");
  const last = [...(body.messages || [])].reverse().find((message) => message.role === "user");
  const groupAiRequest = (body.messages || []).some(
    (message) => message.role === "system" &&
      String(message.content).includes("群聊中的 AI 角色"),
  );
  if (!body.stream) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      choices: [{ message: { content: "测试摘要：用户正在验证 AI 角色的长期记忆。" } }],
    }));
    return;
  }
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const text = groupAiRequest
    ? "这是来自本地模拟供应商的群聊 AI 测试回复。"
    : `这是来自本地模拟供应商的流式回复。你刚才说：“${last?.content || ""}”。`;
  for (const character of Array.from(text)) {
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: character } }] })}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 45));
  }
  response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.write("data: [DONE]\n\n");
  response.end();
});

server.listen(port, "0.0.0.0");
