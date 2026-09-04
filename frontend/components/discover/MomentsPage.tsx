"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Flag, Heart, ImagePlus, LoaderCircle, MessageCircle, Pencil, RefreshCw, Send, Trash2, X } from "lucide-react";
import { api, uploadFile } from "@/lib/api";
import type { Moment, MomentComment, User } from "@/lib/types";
import { Avatar } from "../Avatar";

type MomentsResponse = { moments: Moment[]; hasMore: boolean };
type MomentResponse = { moment: Moment };
type CommentsResponse = { comments: MomentComment[] };
type CommentResponse = { comment: MomentComment };
type LocalImage = { file: File; preview: string };

type MomentsPageProps = {
  token: string;
  currentUser: User;
  onBack: () => void;
  onNotice: (message: string) => void;
  onOpenProfile: (userId: number) => void;
};

function timeLabel(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function releaseImages(images: LocalImage[]) {
  images.forEach((image) => URL.revokeObjectURL(image.preview));
}

function selectedImages(event: ChangeEvent<HTMLInputElement>, currentCount: number, onNotice: (message: string) => void) {
  const available = Math.max(0, 9 - currentCount);
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (!available)
  {
    onNotice("一条动态最多添加 9 张图片");
    return [];
  }
  const accepted = files.filter((file) => file.type.startsWith("image/") && file.size <= 10 * 1024 * 1024).slice(0, available);
  if (accepted.length !== files.length) onNotice("已忽略超出数量、非图片或大于 10MB 的文件");
  return accepted.map((file) => ({ file, preview: URL.createObjectURL(file) }));
}

function MomentImages({ urls }: { urls: string[] }) {
  if (!urls.length) return null;
  return (
    <div className={`moment-images count-${Math.min(urls.length, 4)}`}>
      {urls.map((url, index) => (
        <a key={`${url}-${index}`} href={url} target="_blank" rel="noreferrer">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt={`动态图片 ${index + 1}`} />
        </a>
      ))}
    </div>
  );
}

export function DiscoverHome({ onBack }: { onBack: () => void }) {
  return (
    <section className="moments-page discover-home">
      <button className="mobile-back discover-mobile-back" type="button" onClick={onBack} aria-label="返回发现列表"><ArrowLeft /></button>
      <div>
        <span className="discover-home-icon"><ImagePlus /></span>
        <h2>发现新鲜事</h2>
        <p>从左侧选择“动态”“小游戏”或“AI 角色”，分享近况、轻松游戏，也能开启有记忆的专属对话。</p>
      </div>
    </section>
  );
}

export function MomentsPage({ token, currentUser, onBack, onNotice, onOpenProfile }: MomentsPageProps) {
  const [moments, setMoments] = useState<Moment[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [posting, setPosting] = useState(false);
  const [content, setContent] = useState("");
  const [images, setImages] = useState<LocalImage[]>([]);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editImages, setEditImages] = useState<string[]>([]);
  const [editNewImages, setEditNewImages] = useState<LocalImage[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [openComments, setOpenComments] = useState<number[]>([]);
  const [commentDrafts, setCommentDrafts] = useState<Record<number, string>>({});
  const [commentBusy, setCommentBusy] = useState<number | null>(null);
  const imagesRef = useRef<LocalImage[]>([]);
  const editNewImagesRef = useRef<LocalImage[]>([]);

  const loadMoments = useCallback(async (append = false) => {
    append ? setLoadingMore(true) : setLoading(true);
    try {
      const before = append && moments.length ? `&before=${moments[moments.length - 1].id}` : "";
      const result = await api<MomentsResponse>(`/moments?limit=20${before}`, {}, token);
      setMoments((current) => append ? [...current, ...result.moments] : result.moments);
      setHasMore(result.hasMore);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "动态加载失败");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [moments, onNotice, token]);

  useEffect(() => {
    void loadMoments(false);
    // The first load should only run when the authenticated session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => { imagesRef.current = images; }, [images]);
  useEffect(() => { editNewImagesRef.current = editNewImages; }, [editNewImages]);
  useEffect(() => () => {
    releaseImages(imagesRef.current);
    releaseImages(editNewImagesRef.current);
  }, []);

  function addImages(event: ChangeEvent<HTMLInputElement>) {
    const next = selectedImages(event, images.length, onNotice);
    if (next.length) setImages((current) => [...current, ...next]);
  }

  function removeImage(index: number) {
    setImages((current) => {
      URL.revokeObjectURL(current[index].preview);
      return current.filter((_, imageIndex) => imageIndex !== index);
    });
  }

  async function publish(event: FormEvent) {
    event.preventDefault();
    if (!content.trim() && !images.length) {
      onNotice("请输入内容或添加图片");
      return;
    }
    setPosting(true);
    try {
      const uploads = await Promise.all(images.map((image) => uploadFile(image.file, token)));
      const result = await api<MomentResponse>("/moments", {
        method: "POST",
        body: JSON.stringify({ content, imageUrls: uploads.map((upload) => upload.url) }),
      }, token);
      setMoments((current) => [result.moment, ...current]);
      setContent("");
      releaseImages(images);
      setImages([]);
      onNotice("动态已发布");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "动态发布失败");
    } finally {
      setPosting(false);
    }
  }

  function beginEdit(moment: Moment) {
    releaseImages(editNewImages);
    setEditingId(moment.id);
    setEditContent(moment.content);
    setEditImages(moment.imageUrls);
    setEditNewImages([]);
  }

  function cancelEdit() {
    releaseImages(editNewImages);
    setEditingId(null);
    setEditNewImages([]);
  }

  function addEditImages(event: ChangeEvent<HTMLInputElement>) {
    const next = selectedImages(event, editImages.length + editNewImages.length, onNotice);
    if (next.length) setEditNewImages((current) => [...current, ...next]);
  }

  async function saveEdit(momentId: number) {
    if (!editContent.trim() && !editImages.length && !editNewImages.length) {
      onNotice("请输入内容或添加图片");
      return;
    }
    setSavingEdit(true);
    try {
      const uploads = await Promise.all(editNewImages.map((image) => uploadFile(image.file, token)));
      const result = await api<MomentResponse>(`/moments/${momentId}`, {
        method: "PATCH",
        body: JSON.stringify({ content: editContent, imageUrls: [...editImages, ...uploads.map((upload) => upload.url)] }),
      }, token);
      setMoments((current) => current.map((moment) => moment.id === momentId ? result.moment : moment));
      cancelEdit();
      onNotice("动态已更新");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "动态修改失败");
    } finally {
      setSavingEdit(false);
    }
  }

  async function deleteMoment(momentId: number) {
    if (!window.confirm("确认删除这条动态吗？删除后无法恢复。")) return;
    try {
      await api(`/moments/${momentId}`, { method: "DELETE" }, token);
      setMoments((current) => current.filter((moment) => moment.id !== momentId));
      onNotice("动态已删除");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "动态删除失败");
    }
  }

  async function reportMoment(moment: Moment) {
    const reason = window.prompt("请输入举报这条动态的原因（3–500 个字符）：");
    if (reason === null) return;
    const normalized = reason.trim();
    if (Array.from(normalized).length < 3 || Array.from(normalized).length > 500) {
      onNotice("举报原因必须为 3–500 个字符");
      return;
    }
    try {
      await api("/reports", {
        method: "POST",
        body: JSON.stringify({ targetType: "moment", targetId: moment.id, reason: normalized }),
      }, token);
      onNotice("举报已提交，管理员会尽快处理");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "举报提交失败");
    }
  }

  async function toggleLike(moment: Moment) {
    setMoments((current) => current.map((item) => item.id === moment.id
      ? { ...item, likedByMe: !item.likedByMe, likeCount: Math.max(0, item.likeCount + (item.likedByMe ? -1 : 1)) }
      : item));
    try {
      const result = await api<{ liked: boolean; likeCount: number }>(`/moments/${moment.id}/likes`, {
        method: moment.likedByMe ? "DELETE" : "POST",
      }, token);
      setMoments((current) => current.map((item) => item.id === moment.id
        ? { ...item, likedByMe: result.liked, likeCount: result.likeCount }
        : item));
    } catch (error) {
      setMoments((current) => current.map((item) => item.id === moment.id ? moment : item));
      onNotice(error instanceof Error ? error.message : "点赞失败");
    }
  }

  async function toggleComments(moment: Moment) {
    const closing = openComments.includes(moment.id);
    setOpenComments((current) => closing ? current.filter((id) => id !== moment.id) : [...current, moment.id]);
    if (closing || moment.comments.length || !moment.commentCount) return;
    setCommentBusy(moment.id);
    try {
      const result = await api<CommentsResponse>(`/moments/${moment.id}/comments`, {}, token);
      setMoments((current) => current.map((item) => item.id === moment.id ? { ...item, comments: result.comments } : item));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "评价加载失败");
    } finally {
      setCommentBusy(null);
    }
  }

  async function submitComment(momentId: number) {
    const content = (commentDrafts[momentId] || "").trim();
    if (!content) return;
    setCommentBusy(momentId);
    try {
      const result = await api<CommentResponse>(`/moments/${momentId}/comments`, {
        method: "POST",
        body: JSON.stringify({ content }),
      }, token);
      setMoments((current) => current.map((moment) => moment.id === momentId
        ? { ...moment, comments: [...moment.comments, result.comment], commentCount: moment.commentCount + 1 }
        : moment));
      setCommentDrafts((current) => ({ ...current, [momentId]: "" }));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "评价发送失败");
    } finally {
      setCommentBusy(null);
    }
  }

  async function deleteComment(momentId: number, commentId: number) {
    try {
      await api(`/moments/${momentId}/comments/${commentId}`, { method: "DELETE" }, token);
      setMoments((current) => current.map((moment) => moment.id === momentId
        ? { ...moment, comments: moment.comments.filter((comment) => comment.id !== commentId), commentCount: Math.max(0, moment.commentCount - 1) }
        : moment));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "评价删除失败");
    }
  }

  return (
    <section className="moments-page">
      <header className="moments-header">
        <button className="mobile-back" type="button" onClick={onBack} aria-label="返回发现列表"><ArrowLeft /></button>
        <div><span className="tiny-label">所有人可见</span><h2>动态</h2></div>
        <button className="moments-refresh" type="button" onClick={() => void loadMoments(false)} disabled={loading} aria-label="刷新动态"><RefreshCw /></button>
      </header>

      <div className="moments-scroller">
        <div className="moments-column">
          <form className="moment-composer" onSubmit={publish}>
            <button className="moment-avatar-button" type="button" onClick={() => onOpenProfile(currentUser.id)}>
              <Avatar name={currentUser.username} src={currentUser.avatarUrl} />
            </button>
            <div className="moment-compose-main">
              <textarea value={content} onChange={(event) => setContent(event.target.value.slice(0, 2000))} placeholder="分享此刻的新鲜事……" rows={3} />
              {!!images.length && (
                <div className="moment-image-previews">
                  {images.map((image, index) => (
                    <span key={image.preview}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={image.preview} alt="" />
                      <button type="button" onClick={() => removeImage(index)} aria-label="移除图片"><X /></button>
                    </span>
                  ))}
                </div>
              )}
              <div className="moment-compose-actions">
                <label className="moment-image-button">
                  <ImagePlus /><span>图片</span>
                  <input type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple onChange={addImages} />
                </label>
                <span className="moment-character-count">{content.length}/2000 · 最多 9 张</span>
                <button className="moment-publish-button" type="submit" disabled={posting || (!content.trim() && !images.length)}>
                  {posting ? <LoaderCircle className="spin" /> : <Send />}<span>{posting ? "发布中" : "发布"}</span>
                </button>
              </div>
            </div>
          </form>

          {loading ? (
            <div className="moments-status"><LoaderCircle className="spin" /><span>正在加载动态</span></div>
          ) : moments.length ? moments.map((moment) => (
            <article className="moment-card" key={moment.id}>
              <button className="moment-avatar-button" type="button" onClick={() => onOpenProfile(moment.author.id)}>
                <Avatar name={moment.author.username} src={moment.author.avatarUrl} />
              </button>
              <div className="moment-card-main">
                <div className="moment-card-heading">
                  <button type="button" onClick={() => onOpenProfile(moment.author.id)}>{moment.author.username}</button>
                  <span><time>{timeLabel(moment.createdAt)}</time>{moment.edited && <i>已编辑</i>}</span>
                  {moment.author.id === currentUser.id && editingId !== moment.id && (
                    <div className="moment-owner-actions">
                      <button type="button" onClick={() => beginEdit(moment)}><Pencil /><span>编辑</span></button>
                      <button className="danger" type="button" onClick={() => void deleteMoment(moment.id)}><Trash2 /><span>删除</span></button>
                    </div>
                  )}
                </div>
                {editingId === moment.id ? (
                  <div className="moment-edit">
                    <textarea value={editContent} onChange={(event) => setEditContent(event.target.value.slice(0, 2000))} rows={4} />
                    {!!editImages.length && (
                      <div className="moment-edit-existing">
                        {editImages.map((url, index) => (
                          <span key={`${url}-${index}`}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={url} alt="" />
                            <button type="button" onClick={() => setEditImages((current) => current.filter((_, imageIndex) => imageIndex !== index))}><X /></button>
                          </span>
                        ))}
                      </div>
                    )}
                    {!!editNewImages.length && (
                      <div className="moment-edit-existing">
                        {editNewImages.map((image, index) => (
                          <span key={image.preview}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={image.preview} alt="" />
                            <button type="button" onClick={() => setEditNewImages((current) => {
                              URL.revokeObjectURL(current[index].preview);
                              return current.filter((_, imageIndex) => imageIndex !== index);
                            })}><X /></button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="moment-edit-actions">
                      <label><ImagePlus />添加图片<input type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple onChange={addEditImages} /></label>
                      <button type="button" onClick={cancelEdit}>取消</button>
                      <button className="save" type="button" disabled={savingEdit} onClick={() => void saveEdit(moment.id)}>{savingEdit ? "保存中" : "保存修改"}</button>
                    </div>
                  </div>
                ) : (
                  <>
                    {moment.content && <p className="moment-content">{moment.content}</p>}
                    <MomentImages urls={moment.imageUrls} />
                    <div className="moment-social-actions">
                      <button className={moment.likedByMe ? "liked" : ""} type="button" onClick={() => void toggleLike(moment)}>
                        <Heart /><span>{moment.likeCount || "点赞"}</span>
                      </button>
                      <button className={openComments.includes(moment.id) ? "active" : ""} type="button" onClick={() => void toggleComments(moment)}>
                        <MessageCircle /><span>{moment.commentCount || "评价"}</span>
                      </button>
                      {moment.author.id !== currentUser.id && (
                        <button type="button" onClick={() => void reportMoment(moment)}>
                          <Flag /><span>举报</span>
                        </button>
                      )}
                    </div>
                    {openComments.includes(moment.id) && (
                      <div className="moment-comments">
                        {commentBusy === moment.id && !moment.comments.length && <div className="moment-comment-loading"><LoaderCircle className="spin" />正在加载</div>}
                        {moment.comments.map((comment) => (
                          <div className="moment-comment" key={comment.id}>
                            <button type="button" onClick={() => onOpenProfile(comment.user.id)}>
                              <Avatar name={comment.user.username} src={comment.user.avatarUrl} size="sm" />
                            </button>
                            <div><b>{comment.user.username}</b><p>{comment.content}</p><time>{timeLabel(comment.createdAt)}</time></div>
                            {comment.user.id === currentUser.id && <button className="moment-comment-delete" type="button" onClick={() => void deleteComment(moment.id, comment.id)} aria-label="删除评价"><X /></button>}
                          </div>
                        ))}
                        <div className="moment-comment-composer">
                          <Avatar name={currentUser.username} src={currentUser.avatarUrl} size="sm" />
                          <input
                            value={commentDrafts[moment.id] || ""}
                            maxLength={500}
                            placeholder="写下你的评价…"
                            onChange={(event) => setCommentDrafts((current) => ({ ...current, [moment.id]: event.target.value }))}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && !event.shiftKey) {
                                event.preventDefault();
                                void submitComment(moment.id);
                              }
                            }}
                          />
                          <button type="button" disabled={commentBusy === moment.id || !(commentDrafts[moment.id] || "").trim()} onClick={() => void submitComment(moment.id)}><Send /></button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </article>
          )) : (
            <div className="moments-status empty"><ImagePlus /><b>还没有动态</b><span>成为第一个分享新鲜事的人吧。</span></div>
          )}

          {hasMore && !loading && (
            <button className="moments-load-more" type="button" disabled={loadingMore} onClick={() => void loadMoments(true)}>
              {loadingMore ? "加载中……" : "加载更多"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
