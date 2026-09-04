export type User = {
  id: number;
  username: string;
  avatarUrl?: string;
  backgroundUrl?: string;
  bio?: string;
  online?: boolean;
  role?: "user" | "admin" | "super_admin";
  status?: "active" | "suspended";
  mustChangePassword?: boolean;
  interactionRestricted?: boolean;
};

export type Conversation = {
  id: number;
  type: "direct" | "group";
  name: string;
  avatarUrl?: string;
  lastMessage?: string;
  lastMessageType?: string;
  lastMessageAt?: string;
  unread: number;
  memberCount?: number;
  peerId?: number;
  currentUserRole?: "owner" | "admin" | "member";
  mandatory?: boolean;
};

export type GroupDetails = {
  id: number;
  name: string;
  avatarUrl?: string;
  backgroundUrl?: string;
  description?: string;
  currentUserRole: "owner" | "admin" | "member";
  mandatory?: boolean;
};

export type GroupMember = Omit<User, "role"> & {
  role: "owner" | "admin" | "member" | "ai";
  memberType?: "user" | "ai";
};

export type GroupAiCharacter = {
  id: number;
  name: string;
  description: string;
  avatarUrl?: string;
  backgroundUrl?: string;
  enabled: boolean;
};

export type Message = {
  id?: number;
  clientRequestId: string;
  conversationId: number;
  senderId: number;
  senderType?: "user" | "ai";
  groupAiCharacterId?: number;
  senderName: string;
  senderAvatar?: string;
  content: string;
  messageType: "text" | "image" | "file" | "system";
  metadata?: Record<string, unknown>;
  createdAt: string;
  recalled?: boolean;
  status?: "sending" | "sent" | "failed";
};

export type Friend = User & {
  friendshipStatus: "pending" | "accepted" | "blocked";
  requestedBy: number;
};

export type GroupInvitation = {
  id: number;
  conversationId: number;
  groupName: string;
  avatarUrl?: string;
  inviterId: number;
  inviterName: string;
};

export type RequestsResponse = {
  friendRequests: User[];
  groupInvitations: GroupInvitation[];
  count: number;
};

export type Moment = {
  id: number;
  author: User;
  content: string;
  imageUrls: string[];
  createdAt: string;
  updatedAt: string;
  edited: boolean;
  likeCount: number;
  commentCount: number;
  likedByMe: boolean;
  comments: MomentComment[];
};

export type MomentComment = {
  id: number;
  user: User;
  content: string;
  createdAt: string;
};
