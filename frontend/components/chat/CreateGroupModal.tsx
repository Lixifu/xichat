"use client";

import { CheckCheck, Users, X } from "lucide-react";
import type { FormEvent } from "react";
import type { Friend } from "@/lib/types";
import { Avatar } from "../Avatar";

type CreateGroupModalProps = {
  groupName: string;
  selectedMemberIds: number[];
  friends: Friend[];
  onlineUserIds: number[];
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
  onNameChange: (value: string) => void;
  onSelectedMemberIdsChange: (ids: number[]) => void;
};

export function CreateGroupModal({
  groupName,
  selectedMemberIds,
  friends,
  onlineUserIds,
  onClose,
  onSubmit,
  onNameChange,
  onSelectedMemberIdsChange,
}: CreateGroupModalProps) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <form className="modal" onSubmit={onSubmit} onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span className="tiny-label">新建空间</span><h3>创建群聊</h3></div>
          <button type="button" onClick={onClose} aria-label="关闭"><X /></button>
        </header>
        <label className="modal-field">
          <span>群聊名称</span>
          <input required maxLength={80} value={groupName} onChange={(event) => onNameChange(event.target.value)} placeholder="例如：周末出游计划" />
        </label>
        <span className="modal-label">选择成员 · 已选 {selectedMemberIds.length}</span>
        <div className="member-picker">
          {friends.map((user) => {
            const selected = selectedMemberIds.includes(user.id);
            return (
              <button
                type="button"
                key={user.id}
                className={selected ? "selected" : ""}
                onClick={() => onSelectedMemberIdsChange(selected ? selectedMemberIds.filter((id) => id !== user.id) : [...selectedMemberIds, user.id])}
              >
                <Avatar name={user.username} src={user.avatarUrl} size="sm" online={onlineUserIds.includes(user.id)} />
                <span>{user.username}</span>
                <i>{selected && <CheckCheck />}</i>
              </button>
            );
          })}
        </div>
        <button className="primary-button" disabled={!groupName.trim() || selectedMemberIds.length < 1}>
          <Users /><span>创建群聊</span>
        </button>
      </form>
    </div>
  );
}
