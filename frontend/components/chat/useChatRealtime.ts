"use client";

import { useEffect, useRef } from "react";
import { createRequestId } from "@/lib/id";
import { useChatStore } from "@/lib/store";
import type { Message } from "@/lib/types";

type ConversationAccessEvent = "conversation.deleted" | "conversation.left" | "conversation.kicked";

type UseChatRealtimeOptions = {
  token: string | null;
  currentUserId?: number;
  loadSidebar: () => void;
  showNotice: (text: string) => void;
  setConversationHidden: (conversationId: number, hidden: boolean) => void;
  onConversationAccessLost: (conversationId: number, eventType: ConversationAccessEvent) => void;
};

export function useChatRealtime({
  token,
  currentUserId,
  loadSidebar,
  showNotice,
  setConversationHidden,
  onConversationAccessLost,
}: UseChatRealtimeOptions) {
  const {
    setConnectionState,
    addMessage,
    ackMessage,
    failMessage,
    recallMessage,
    removeMessage,
    setOnline,
    setTyping,
    setGroupAiThinking,
    removeConversation,
    logout,
  } = useChatStore();
  const socketRef = useRef<WebSocket | null>(null);
  const retryRef = useRef(0);

  useEffect(() => {
    if (!token) return;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const connect = () => {
      if (disposed) return;
      setConnectionState("connecting");
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const socket = new WebSocket(`${protocol}://${location.host}/ws?token=${encodeURIComponent(token)}`);
      socketRef.current = socket;

      socket.onopen = () => {
        retryRef.current = 0;
        setConnectionState("online");
        heartbeat = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "heartbeat", requestId: createRequestId(), data: {} }));
          }
        }, 25000);
      };

      socket.onmessage = (event) => {
        try {
          const packet = JSON.parse(event.data) as { type: string; requestId?: string; data?: Record<string, unknown> };
          const data = packet.data || {};
          if (packet.type === "auth.error" || packet.type === "auth.suspended") {
            if (packet.type === "auth.suspended") window.alert(String(data.reason || "账户已被管理员停用"));
            logout();
            return;
          }
          if (packet.type === "message.new") {
            const incoming = {
              ...(data as unknown as Message),
              senderType: data.senderType === "ai" ? "ai" : "user",
            } as Message;
            addMessage(incoming);
            if (incoming.senderType === "ai" || incoming.senderId !== currentUserId)
              setConversationHidden(incoming.conversationId, false);
          }
          if (packet.type === "message.ack" && packet.requestId) {
            ackMessage(packet.requestId, Number(data.messageId), String(data.createdAt));
          }
          if (packet.type === "message.error" && packet.requestId) {
            failMessage(packet.requestId);
            showNotice(String(data.error || "消息发送失败"));
          }
          if (packet.type === "message.recalled") {
            recallMessage(Number(data.conversationId), Number(data.messageId), String(data.content || "消息已撤回"));
          }
          if (packet.type === "message.deleted") {
            removeMessage(Number(data.conversationId), Number(data.messageId));
            showNotice(String(data.reason || "消息已被管理员删除"));
          }
          if (packet.type === "presence.snapshot" && Array.isArray(data.userIds)) {
            (data.userIds as number[]).forEach((id) => setOnline(Number(id), true));
          }
          if (packet.type === "presence.online" || packet.type === "presence.offline") {
            setOnline(Number(data.userId), packet.type === "presence.online");
          }
          if (packet.type === "typing.start" || packet.type === "typing.stop") {
            if (Number(data.userId) !== currentUserId) {
              setTyping(Number(data.conversationId), String(data.username), packet.type === "typing.start");
            }
          }
          if (packet.type === "group_ai.queued") {
            const position = Number(data.queuePosition || 1);
            showNotice(position > 1
              ? `${String(data.characterName || "AI")} 已进入队列，前面还有 ${position - 1} 条`
              : `${String(data.characterName || "AI")} 已收到消息`);
          }
          if (packet.type === "group_ai.thinking.start" ||
              packet.type === "group_ai.thinking.stop") {
            setGroupAiThinking(
              Number(data.conversationId),
              String(data.characterName || "AI"),
              packet.type === "group_ai.thinking.start",
            );
          }
          if (packet.type === "group_ai.rejected") {
            showNotice(String(data.message || "AI 暂时无法回复，请稍后再试"));
          }
          if (packet.type === "conversation.updated" || packet.type === "requests.updated") loadSidebar();
          if (packet.type === "conversation.deleted" || packet.type === "conversation.left" || packet.type === "conversation.kicked") {
            const conversationId = Number(data.conversationId);
            if (Number.isFinite(conversationId)) {
              removeConversation(conversationId);
              onConversationAccessLost(conversationId, packet.type);
            }
          }
        } catch {
          // Malformed frames are ignored without dropping the live connection.
        }
      };

      socket.onclose = (event) => {
        if (heartbeat) clearInterval(heartbeat);
        setConnectionState("offline");
        if (event.code === 4001) {
          logout();
          return;
        }
        if (!disposed) {
          const delay = Math.min(1000 * 2 ** retryRef.current++, 15000);
          retryTimer = setTimeout(connect, delay);
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (heartbeat) clearInterval(heartbeat);
      socketRef.current?.close(1000, "page closed");
    };
  }, [
    token,
    currentUserId,
    setConnectionState,
    addMessage,
    ackMessage,
    failMessage,
    recallMessage,
    removeMessage,
    setOnline,
    setTyping,
    setGroupAiThinking,
    removeConversation,
    logout,
    loadSidebar,
    showNotice,
    setConversationHidden,
    onConversationAccessLost,
  ]);

  return socketRef;
}
