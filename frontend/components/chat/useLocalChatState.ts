"use client";

import { useCallback, useEffect, useState } from "react";

function readIdList(key: string) {
  const parsed = JSON.parse(localStorage.getItem(key) || "[]");
  return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isFinite) : [];
}

export function useLocalChatState(currentUserId?: number) {
  const [pinnedUserIds, setPinnedUserIds] = useState<number[]>([]);
  const [pinnedConversationIds, setPinnedConversationIds] = useState<number[]>([]);
  const [clearedConversationIds, setClearedConversationIds] = useState<number[]>([]);
  const [hiddenConversationIds, setHiddenConversationIds] = useState<number[]>([]);
  const [hiddenMessageIds, setHiddenMessageIds] = useState<number[]>([]);

  useEffect(() => {
    if (!currentUserId) return;
    const keys = {
      pinnedUsers: `xichat_pinned_users_${currentUserId}`,
      pinnedConversations: `xichat_pinned_conversations_${currentUserId}`,
      clearedConversations: `xichat_cleared_conversations_${currentUserId}`,
      hiddenConversations: `xichat_hidden_conversations_${currentUserId}`,
      hiddenMessages: `xichat_hidden_messages_${currentUserId}`,
    };
    try {
      setPinnedUserIds(readIdList(keys.pinnedUsers));
      setPinnedConversationIds(readIdList(keys.pinnedConversations));
      setClearedConversationIds(readIdList(keys.clearedConversations));
      setHiddenConversationIds(readIdList(keys.hiddenConversations));
      setHiddenMessageIds(readIdList(keys.hiddenMessages));
    } catch {
      Object.values(keys).forEach((key) => localStorage.removeItem(key));
    }
  }, [currentUserId]);

  const setConversationHidden = useCallback((conversationId: number, hidden: boolean) => {
    if (!currentUserId) return;
    setHiddenConversationIds((current) => {
      const next = hidden
        ? Array.from(new Set([...current, conversationId]))
        : current.filter((id) => id !== conversationId);
      localStorage.setItem(`xichat_hidden_conversations_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const togglePinnedUser = useCallback((userId: number) => {
    if (!currentUserId) return;
    setPinnedUserIds((current) => {
      const next = current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId];
      localStorage.setItem(`xichat_pinned_users_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const togglePinnedConversation = useCallback((conversationId: number) => {
    if (!currentUserId) return;
    setPinnedConversationIds((current) => {
      const next = current.includes(conversationId) ? current.filter((id) => id !== conversationId) : [...current, conversationId];
      localStorage.setItem(`xichat_pinned_conversations_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const removePinnedConversation = useCallback((conversationId: number) => {
    if (!currentUserId) return;
    setPinnedConversationIds((current) => {
      const next = current.filter((id) => id !== conversationId);
      localStorage.setItem(`xichat_pinned_conversations_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const hideMessage = useCallback((messageId: number) => {
    if (!currentUserId) return;
    setHiddenMessageIds((current) => {
      const next = Array.from(new Set([...current, messageId]));
      localStorage.setItem(`xichat_hidden_messages_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const clearConversation = useCallback((conversationId: number) => {
    if (!currentUserId) return;
    setClearedConversationIds((current) => {
      const next = Array.from(new Set([...current, conversationId]));
      localStorage.setItem(`xichat_cleared_conversations_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  const restoreConversation = useCallback((conversationId: number) => {
    if (!currentUserId) return;
    setClearedConversationIds((current) => {
      const next = current.filter((id) => id !== conversationId);
      localStorage.setItem(`xichat_cleared_conversations_${currentUserId}`, JSON.stringify(next));
      return next;
    });
  }, [currentUserId]);

  return {
    pinnedUserIds,
    pinnedConversationIds,
    clearedConversationIds,
    hiddenConversationIds,
    hiddenMessageIds,
    setConversationHidden,
    togglePinnedUser,
    togglePinnedConversation,
    removePinnedConversation,
    hideMessage,
    clearConversation,
    restoreConversation,
  };
}
