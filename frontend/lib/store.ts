import { create } from "zustand";
import type { Conversation, Message, User } from "./types";

type ChatState = {
  token: string | null;
  currentUser: User | null;
  conversations: Conversation[];
  users: User[];
  messages: Record<number, Message[]>;
  activeConversationId: number | null;
  onlineUserIds: number[];
  typingByConversation: Record<number, string[]>;
  groupAiThinkingByConversation: Record<number, string>;
  connectionState: "offline" | "connecting" | "online";
  hydrate: () => void;
  setSession: (token: string, user: User) => void;
  logout: () => void;
  setConversations: (conversations: Conversation[]) => void;
  removeConversation: (conversationId: number) => void;
  setUsers: (users: User[]) => void;
  setMessages: (conversationId: number, messages: Message[], prepend?: boolean) => void;
  addMessage: (message: Message) => void;
  recallMessage: (conversationId: number, messageId: number, content: string) => void;
  removeMessage: (conversationId: number, messageId: number) => void;
  ackMessage: (requestId: string, id: number, createdAt: string) => void;
  failMessage: (requestId: string) => void;
  setActiveConversation: (id: number | null) => void;
  setOnline: (userId: number, online: boolean) => void;
  setTyping: (conversationId: number, username: string, typing: boolean) => void;
  setGroupAiThinking: (conversationId: number, characterName: string, thinking: boolean) => void;
  setConnectionState: (state: ChatState["connectionState"]) => void;
};

export const useChatStore = create<ChatState>((set, get) => ({
  token: null,
  currentUser: null,
  conversations: [],
  users: [],
  messages: {},
  activeConversationId: null,
  onlineUserIds: [],
  typingByConversation: {},
  groupAiThinkingByConversation: {},
  connectionState: "offline",

  hydrate: () => {
    try {
      const token = localStorage.getItem("xichat_token");
      const rawUser = localStorage.getItem("xichat_user");
      if (token && rawUser) set({ token, currentUser: JSON.parse(rawUser) });
    } catch {
      localStorage.removeItem("xichat_token");
      localStorage.removeItem("xichat_user");
    }
  },

  setSession: (token, user) => {
    localStorage.setItem("xichat_token", token);
    localStorage.setItem("xichat_user", JSON.stringify(user));
    set({ token, currentUser: user });
  },

  logout: () => {
    localStorage.removeItem("xichat_token");
    localStorage.removeItem("xichat_user");
    set({
      token: null,
      currentUser: null,
      conversations: [],
      messages: {},
      activeConversationId: null,
      typingByConversation: {},
      groupAiThinkingByConversation: {},
    });
  },

  setConversations: (conversations) => set({ conversations }),
  removeConversation: (conversationId) =>
    set((state) => {
      const nextMessages = { ...state.messages };
      const nextTyping = { ...state.typingByConversation };
      const nextAiThinking = { ...state.groupAiThinkingByConversation };
      delete nextMessages[conversationId];
      delete nextTyping[conversationId];
      delete nextAiThinking[conversationId];
      return {
        conversations: state.conversations.filter((conversation) => conversation.id !== conversationId),
        messages: nextMessages,
        typingByConversation: nextTyping,
        groupAiThinkingByConversation: nextAiThinking,
        activeConversationId: state.activeConversationId === conversationId ? null : state.activeConversationId,
      };
    }),
  setUsers: (users) => set({ users }),

  setMessages: (conversationId, incoming, prepend = false) =>
    set((state) => {
      const current = state.messages[conversationId] || [];
      const merged = prepend ? [...incoming, ...current] : incoming;
      const seen = new Set<string>();
      return {
        messages: {
          ...state.messages,
          [conversationId]: merged.filter((message) => {
            const key = message.id ? `id:${message.id}` : `req:${message.clientRequestId}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          }),
        },
      };
    }),

  addMessage: (message) =>
    set((state) => {
      const list = state.messages[message.conversationId] || [];
      const index = list.findIndex(
        (item) => (message.id && item.id === message.id) || item.clientRequestId === message.clientRequestId,
      );
      const next = [...list];
      if (index >= 0) next[index] = { ...next[index], ...message, status: "sent" };
      else next.push(message);
      const conversations = state.conversations
        .map((conversation) =>
          conversation.id === message.conversationId
            ? {
                ...conversation,
                lastMessage: message.messageType === "text" ? message.content : `[${message.messageType === "image" ? "图片" : "文件"}]`,
                lastMessageAt: message.createdAt,
                unread:
                  state.activeConversationId === message.conversationId ||
                  (message.senderType !== "ai" && message.senderId === state.currentUser?.id)
                    ? conversation.unread
                    : conversation.unread + 1,
              }
            : conversation,
        )
        .sort((a, b) => (b.lastMessageAt || "").localeCompare(a.lastMessageAt || ""));
      return { messages: { ...state.messages, [message.conversationId]: next }, conversations };
    }),

  recallMessage: (conversationId, messageId, content) =>
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: (state.messages[conversationId] || []).map((message) =>
          message.id === messageId
            ? { ...message, content, messageType: "system", metadata: { recalled: true }, recalled: true, status: "sent" }
            : message,
        ),
      },
      conversations: state.conversations.map((conversation) =>
        conversation.id === conversationId && (state.messages[conversationId] || []).at(-1)?.id === messageId
          ? { ...conversation, lastMessage: content, lastMessageType: "system" }
          : conversation,
      ),
    })),

  removeMessage: (conversationId, messageId) =>
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: (state.messages[conversationId] || []).filter((message) => message.id !== messageId),
      },
      conversations: state.conversations.map((conversation) =>
        conversation.id === conversationId && (state.messages[conversationId] || []).at(-1)?.id === messageId
          ? { ...conversation, lastMessage: "消息已被管理员删除", lastMessageType: "system" }
          : conversation,
      ),
    })),

  ackMessage: (requestId, id, createdAt) =>
    set((state) => {
      const messages = { ...state.messages };
      for (const key of Object.keys(messages)) {
        messages[Number(key)] = messages[Number(key)].map((message) =>
          message.clientRequestId === requestId ? { ...message, id, createdAt, status: "sent" } : message,
        );
      }
      return { messages };
    }),

  failMessage: (requestId) =>
    set((state) => {
      const messages = { ...state.messages };
      for (const key of Object.keys(messages)) {
        messages[Number(key)] = messages[Number(key)].map((message) =>
          message.clientRequestId === requestId ? { ...message, status: "failed" } : message,
        );
      }
      return { messages };
    }),

  setActiveConversation: (id) =>
    set((state) => ({
      activeConversationId: id,
      conversations: state.conversations.map((conversation) =>
        conversation.id === id ? { ...conversation, unread: 0 } : conversation,
      ),
    })),

  setOnline: (userId, online) =>
    set((state) => ({
      onlineUserIds: online
        ? Array.from(new Set([...state.onlineUserIds, userId]))
        : state.onlineUserIds.filter((id) => id !== userId),
    })),

  setTyping: (conversationId, username, typing) =>
    set((state) => {
      const current = state.typingByConversation[conversationId] || [];
      return {
        typingByConversation: {
          ...state.typingByConversation,
          [conversationId]: typing
            ? Array.from(new Set([...current, username]))
            : current.filter((name) => name !== username),
        },
      };
    }),

  setGroupAiThinking: (conversationId, characterName, thinking) =>
    set((state) => {
      const next = { ...state.groupAiThinkingByConversation };
      if (thinking) next[conversationId] = characterName;
      else delete next[conversationId];
      return { groupAiThinkingByConversation: next };
    }),

  setConnectionState: (connectionState) => set({ connectionState }),
}));
