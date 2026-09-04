import type { Conversation } from "@/lib/types";

export type Accent = "blue" | "coral" | "mint" | "violet" | "amber";
export type ThemePreference = "light" | "dark" | "system";
export type Preferences = {
  enterToSend: boolean;
  compactMode: boolean;
  theme: ThemePreference;
  accent: Accent;
};

export type UserContextMenuState = {
  x: number;
  y: number;
  userId: number;
  username: string;
};

export type ConversationContextMenuState = {
  x: number;
  y: number;
  conversation: Conversation;
};

export const commonEmojis = ["😀", "😂", "🥰", "😍", "😊", "😉", "😎", "🥳", "😭", "😡", "🤔", "😴", "👍", "👏", "🙏", "💪", "❤️", "💔", "🔥", "🎉", "✨", "🌹", "☕", "🍻"];

export function conversationTimeLabel(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

export function conversationPreview(conversation: Conversation) {
  if (!conversation.lastMessage) return "开启一段新对话";
  if (conversation.lastMessageType === "image") return "[图片]";
  if (conversation.lastMessageType === "file") return "[文件]";
  return conversation.lastMessage;
}
