"use client";

import { Bot, LoaderCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { GroupAiCharacter } from "@/lib/types";
import { Avatar } from "./Avatar";

type GroupAiProfileModalProps = {
  conversationId: number;
  token: string;
  onClose: () => void;
  onNotice: (message: string) => void;
};

export function GroupAiProfileModal({
  conversationId,
  token,
  onClose,
  onNotice,
}: GroupAiProfileModalProps) {
  const [character, setCharacter] = useState<GroupAiCharacter | null>(null);

  useEffect(() => {
    let active = true;
    api<{ character: GroupAiCharacter }>(
      `/conversations/${conversationId}/ai-character`,
      {},
      token,
    )
      .then((result) => {
        if (active) setCharacter(result.character);
      })
      .catch((error) => {
        onNotice(error instanceof Error ? error.message : "AI 角色资料加载失败");
        onClose();
      });
    return () => {
      active = false;
    };
  }, [conversationId, token, onClose, onNotice]);

  return (
    <div className="modal-backdrop profile-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="profile-modal group-ai-profile-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${character?.name || "AI 角色"}的资料`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <button className="profile-close" type="button" onClick={onClose} aria-label="关闭 AI 角色资料">
          <X />
        </button>
        <div
          className={`profile-cover ${character?.backgroundUrl ? "has-image" : ""}`}
          style={character?.backgroundUrl
            ? { backgroundImage: `url(${character.backgroundUrl})` }
            : undefined}
        />
        <div className="profile-content">
          <div className="profile-avatar-wrap">
            <Avatar
              name={character?.name || "AI"}
              src={character?.avatarUrl}
              size="xl"
            />
          </div>
          {!character ? (
            <div className="profile-loading">
              <LoaderCircle className="spin" />
              <span>正在加载 AI 角色资料…</span>
            </div>
          ) : (
            <div className="profile-summary">
              <div className="profile-name-row">
                <div>
                  <h3>{character.name}</h3>
                  <span className="group-ai-identity"><Bot /> AI 角色</span>
                </div>
                {!character.enabled && <span className="profile-presence">已停用</span>}
              </div>
              <p>{character.description || "这个 AI 角色还没有填写简介。"}</p>
              <div className="group-ai-profile-note">
                <Bot />
                <span>这是由平台管理员为当前群聊配置的虚拟成员。</span>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
