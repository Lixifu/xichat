"use client";

import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, RefObject } from "react";
import { uploadFile } from "@/lib/api";
import { createRequestId } from "@/lib/id";
import { useChatStore } from "@/lib/store";
import type { Message, User } from "@/lib/types";

type MessageQuote = {
  messageId?: number;
  senderId: number;
  senderType: "user" | "ai";
  senderName: string;
  content: string;
  messageType: Message["messageType"];
};

type UseChatComposerOptions = {
  token: string | null;
  activeConversationId: number | null;
  currentUser: User | null;
  quotedMessage: Message | null;
  socketRef: RefObject<WebSocket | null>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  showNotice: (text: string) => void;
  clearQuotedMessage: () => void;
  closeEmojiMenu: () => void;
};

export function useChatComposer({
  token,
  activeConversationId,
  currentUser,
  quotedMessage,
  socketRef,
  composerRef,
  showNotice,
  clearQuotedMessage,
  closeEmojiMenu,
}: UseChatComposerOptions) {
  const { addMessage, failMessage } = useChatStore();
  const [composer, setComposer] = useState("");
  const [uploading, setUploading] = useState(false);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
  }, []);

  function sendPacket(type: string, data: Record<string, unknown>, requestId = createRequestId()) {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      showNotice("正在重新连接，请稍后再试");
      return false;
    }
    socket.send(JSON.stringify({ type, requestId, data }));
    return true;
  }

  function sendMessage(content: string, messageType: Message["messageType"] = "text", metadata: Record<string, unknown> = {}) {
    if (!activeConversationId || !currentUser || !content.trim()) return;
    const requestId = createRequestId();
    const finalMetadata: Record<string, unknown> = quotedMessage ? {
      ...metadata,
      quote: {
        messageId: quotedMessage.id,
        senderId: quotedMessage.senderId,
        senderType: quotedMessage.senderType || "user",
        senderName: quotedMessage.senderName,
        content: quotedMessage.content.slice(0, 500),
        messageType: quotedMessage.messageType,
      } satisfies MessageQuote,
    } : metadata;
    const message: Message = {
      clientRequestId: requestId,
      conversationId: activeConversationId,
      senderId: currentUser.id,
      senderType: "user",
      senderName: currentUser.username,
      senderAvatar: currentUser.avatarUrl,
      content: content.trim(),
      messageType,
      metadata: finalMetadata,
      createdAt: new Date().toISOString(),
      status: "sending",
    };
    addMessage(message);
    if (!sendPacket("message.send", {
      conversationId: activeConversationId,
      content: message.content,
      messageType,
      metadata: finalMetadata,
    }, requestId)) {
      failMessage(requestId);
    }
    clearQuotedMessage();
  }

  function submitMessage(event: FormEvent) {
    event.preventDefault();
    const value = composer;
    if (!value.trim()) return;
    sendMessage(value);
    setComposer("");
    closeEmojiMenu();
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    if (activeConversationId) sendPacket("typing.stop", { conversationId: activeConversationId });
  }

  function composerChanged(value: string) {
    setComposer(value);
    if (!activeConversationId) return;
    sendPacket("typing.start", { conversationId: activeConversationId });
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => sendPacket("typing.stop", { conversationId: activeConversationId }), 1600);
  }

  function insertEmoji(emoji: string) {
    composerChanged(`${composer}${emoji}`);
    closeEmojiMenu();
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }

  async function selectedFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !token) return;
    if (file.size > 10 * 1024 * 1024) {
      showNotice("文件不能超过 10MB");
      return;
    }
    setUploading(true);
    try {
      const result = await uploadFile(file, token);
      const type: Message["messageType"] = result.mimeType.startsWith("image/") ? "image" : "file";
      sendMessage(result.url, type, {
        fileName: result.fileName,
        size: result.size,
        mimeType: result.mimeType,
      });
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "上传失败");
    } finally {
      setUploading(false);
    }
  }

  return {
    composer,
    uploading,
    submitMessage,
    composerChanged,
    insertEmoji,
    selectedFile,
  };
}
