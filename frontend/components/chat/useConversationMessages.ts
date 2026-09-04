"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject, UIEvent } from "react";
import { api } from "@/lib/api";
import { createRequestId } from "@/lib/id";
import { useChatStore } from "@/lib/store";
import type { Message } from "@/lib/types";

type MessagesResponse = {
  messages: Message[];
  hasMore: boolean;
};

type UseConversationMessagesOptions = {
  token: string | null;
  activeConversationId: number | null;
  messages: Record<number, Message[]>;
  clearedConversationIds: number[];
  hiddenMessageIds: number[];
  socketRef: RefObject<WebSocket | null>;
  showNotice: (text: string) => void;
};

export function useConversationMessages({
  token,
  activeConversationId,
  messages,
  clearedConversationIds,
  hiddenMessageIds,
  socketRef,
  showNotice,
}: UseConversationMessagesOptions) {
  const { setMessages } = useChatStore();
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [hasMore, setHasMore] = useState<Record<number, boolean>>({});
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const messageScrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollLoadArmedRef = useRef(false);
  const pendingPrependRef = useRef<{ conversationId: number; scrollHeight: number; scrollTop: number } | null>(null);

  const activeMessages = activeConversationId ? messages[activeConversationId] || [] : [];
  const visibleActiveMessages = activeMessages.filter((message) => !message.id || !hiddenMessageIds.includes(message.id));
  const activeHistoryCleared = activeConversationId ? clearedConversationIds.includes(activeConversationId) : false;

  const loadMessages = useCallback(async (conversationId: number, older = false) => {
    if (!token || loadingMessages) return;
    setLoadingMessages(true);
    try {
      const current = messages[conversationId] || [];
      const oldestId = older ? current.find((message) => message.id)?.id : undefined;
      const suffix = oldestId ? `?before=${oldestId}&limit=30` : "?limit=30";
      const response = await api<MessagesResponse>(`/conversations/${conversationId}/messages${suffix}`, {}, token);
      const scroller = messageScrollerRef.current;
      if (older && scroller) {
        pendingPrependRef.current = {
          conversationId,
          scrollHeight: scroller.scrollHeight,
          scrollTop: scroller.scrollTop,
        };
      }
      setMessages(conversationId, response.messages, older);
      setHasMore((value) => ({ ...value, [conversationId]: response.hasMore }));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "消息加载失败");
    } finally {
      setLoadingMessages(false);
    }
  }, [token, loadingMessages, messages, setMessages, showNotice]);

  useEffect(() => {
    if (!activeConversationId) return;
    scrollLoadArmedRef.current = false;
    if (messages[activeConversationId] === undefined) {
      if (clearedConversationIds.includes(activeConversationId)) setMessages(activeConversationId, []);
      else void loadMessages(activeConversationId);
    }
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({
        type: "message.read",
        requestId: createRequestId(),
        data: { conversationId: activeConversationId },
      }));
    }
  }, [activeConversationId, clearedConversationIds]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const scroller = messageScrollerRef.current;
    const pending = pendingPrependRef.current;
    if (scroller && pending?.conversationId === activeConversationId) {
      scroller.scrollTop = scroller.scrollHeight - pending.scrollHeight + pending.scrollTop;
      pendingPrependRef.current = null;
      return;
    }
    messageEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [activeMessages.length, activeConversationId]);

  function messageScrollerChanged(event: UIEvent<HTMLDivElement>) {
    const scroller = event.currentTarget;
    if (scroller.scrollTop > 24) scrollLoadArmedRef.current = true;
    if (
      scroller.scrollTop <= 4 &&
      scrollLoadArmedRef.current &&
      activeConversationId &&
      hasMore[activeConversationId] &&
      !loadingMessages &&
      !activeHistoryCleared
    ) {
      scrollLoadArmedRef.current = false;
      void loadMessages(activeConversationId, true);
    }
  }

  function markConversationCleared(conversationId: number) {
    setHasMore((current) => ({ ...current, [conversationId]: false }));
  }

  return {
    activeMessages,
    visibleActiveMessages,
    activeHistoryCleared,
    loadingMessages,
    messageEndRef,
    messageScrollerRef,
    loadMessages,
    messageScrollerChanged,
    markConversationCleared,
  };
}
