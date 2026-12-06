import React, { useEffect, useState } from 'react';
import { Plus, Users, X, ArrowRight, Layers, Trash2, Lock, KeyRound, Search } from 'lucide-react';
import type { RoomMeta } from '../protocol/types';

interface RoomModalProps {
  open: boolean;
  currentRoomId: string;
  userName: string;
  onClose: () => void;
  onSelectRoom: (roomId: string, password?: string) => void;
  onChangeUserName: (name: string) => void;
}

type PromptMode = 'join' | 'claim' | 'manage' | 'delete' | 'deleteUnlocked';

interface PromptState {
  mode: PromptMode;
  roomId: string;
  roomName: string;
  locked: boolean;
}

const PROMPT_HINTS: Record<PromptMode, string> = {
  join: '该房间已上锁，输入房间密码进入',
  claim: '设置房间密码（先到先得：设置后你即成为房主，进入、删除、改密均需此密码）',
  manage: '输入当前密码以授权；新密码留空则解除锁定',
  delete: '删除房间不可恢复，输入房间密码确认',
  deleteUnlocked: '该房间未设密码。删除后全部画板数据（操作日志与快照）将永久清除且不可恢复，确定继续吗？',
};

export const RoomModal: React.FC<RoomModalProps> = ({
  open,
  currentRoomId,
  userName,
  onClose,
  onSelectRoom,
  onChangeUserName,
}) => {
  const [rooms, setRooms] = useState<RoomMeta[]>([]);
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomPassword, setNewRoomPassword] = useState('');
  const [search, setSearch] = useState('');
  const [nickInput, setNickInput] = useState(userName);
  const [loading, setLoading] = useState(false);

  // Inline password prompt state (one panel at a time).
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [promptPwd, setPromptPwd] = useState('');
  const [promptNewPwd, setPromptNewPwd] = useState('');
  const [promptError, setPromptError] = useState('');
  const [promptBusy, setPromptBusy] = useState(false);

  const fetchRooms = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/rooms');
      if (res.ok) {
        const data = (await res.json()) as { rooms: RoomMeta[] };
        setRooms(data.rooms || []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setNickInput(userName);
      void fetchRooms();
    }
  }, [open, userName]);

  if (!open) return null;

  const closePrompt = () => {
    setPrompt(null);
    setPromptPwd('');
    setPromptNewPwd('');
    setPromptError('');
    setPromptBusy(false);
  };

  const openPrompt = (mode: PromptMode, room: RoomMeta) => {
    closePrompt();
    setPrompt({ mode, roomId: room.roomId, roomName: room.name, locked: Boolean(room.hasPassword) });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newRoomName.trim() || `讨论室 ${rooms.length + 1}`;
    const password = newRoomPassword.trim();
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password: password || undefined }),
    });
    if (res.ok) {
      const created = (await res.json()) as RoomMeta;
      setNewRoomName('');
      setNewRoomPassword('');
      onSelectRoom(created.roomId, password || undefined);
      onClose();
    }
  };

  const handleDelete = async (e: React.MouseEvent, room: RoomMeta) => {
    e.stopPropagation();
    if (room.roomId === currentRoomId) return;
    // Both cases go through an inline confirm panel; locked rooms additionally require the password.
    openPrompt(room.hasPassword ? 'delete' : 'deleteUnlocked', room);
  };

  const handleRoomClick = (room: RoomMeta) => {
    // Locked rooms need the password first; the current room is already unlocked in this session.
    if (room.hasPassword && room.roomId !== currentRoomId) {
      openPrompt('join', room);
      return;
    }
    onSelectRoom(room.roomId);
    onClose();
  };

  const submitPrompt = async () => {
    if (!prompt || promptBusy) return;
    setPromptBusy(true);
    setPromptError('');
    const { mode, roomId } = prompt;
    const pwd = promptPwd.trim();

    try {
      if (mode === 'join') {
        if (!pwd) {
          setPromptError('请输入房间密码');
          return;
        }
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd }),
        });
        if (!res.ok) {
          setPromptError(res.status === 403 ? '房间密码错误' : '校验失败，请稍后重试');
          return;
        }
        onSelectRoom(roomId, pwd);
        onClose();
        return;
      }

      if (mode === 'claim' || mode === 'manage') {
        const newPassword = mode === 'claim' ? pwd : promptNewPwd.trim();
        if (mode === 'claim' && !newPassword) {
          setPromptError('密码不能为空');
          return;
        }
        if (newPassword.length > 64) {
          setPromptError('密码过长（最多 64 字符）');
          return;
        }
        if (mode === 'manage' && newPassword && promptPwd.trim() === newPassword) {
          setPromptError('新密码与当前密码相同');
          return;
        }
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword: pwd, newPassword: newPassword || undefined }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: string } | null;
          setPromptError(data?.error || (res.status === 403 ? '当前密码错误' : '操作失败，请稍后重试'));
          return;
        }
        closePrompt();
        void fetchRooms();
        return;
      }

      if (mode === 'deleteUnlocked') {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
        if (!res.ok) {
          setPromptError('删除失败，请稍后重试');
          return;
        }
        closePrompt();
        void fetchRooms();
        return;
      }

      // mode === 'delete'
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pwd }),
      });
      if (!res.ok) {
        setPromptError(res.status === 403 ? '房间密码错误，无法删除' : '删除失败，请稍后重试');
        return;
      }
      closePrompt();
      void fetchRooms();
    } finally {
      setPromptBusy(false);
    }
  };

  const query = search.trim().toLowerCase();
  const visibleRooms = rooms.filter(
    (r) => !query || r.name.toLowerCase().includes(query) || r.roomId.toLowerCase().includes(query)
  );

  const pwdInputClass =
    'flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-[2px]">
      <div className="glass-panel w-full max-w-lg overflow-hidden rounded-2xl bg-white/95">
        <div className="flex items-center justify-between border-b border-slate-200/80 px-5 py-4">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900">协同房间与身份设置</h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 p-5">
          {/* Nickname */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-500">你的协作者昵称</label>
            <div className="flex gap-2">
              <input
                value={nickInput}
                onChange={(e) => setNickInput(e.target.value)}
                maxLength={20}
                className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
              />
              <button
                type="button"
                onClick={() => {
                  if (nickInput.trim()) onChangeUserName(nickInput.trim());
                }}
                className="rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-slate-800"
              >
                保存昵称
              </button>
            </div>
          </div>

          {/* Create room */}
          <form onSubmit={handleCreate} className="space-y-1.5">
            <label className="text-xs font-medium text-slate-500">新建协同白板房间</label>
            <input
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              placeholder="输入房间名称，例如：架构评审会"
              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
            />
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Lock className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-300" />
                <input
                  value={newRoomPassword}
                  onChange={(e) => setNewRoomPassword(e.target.value)}
                  type="password"
                  maxLength={64}
                  placeholder="可选：房间密码（防止陌生人进入与删除）"
                  className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-8 pr-3 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 self-stretch rounded-xl bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-blue-700"
              >
                <Plus className="h-3.5 w-3.5" />
                创建并进入
              </button>
            </div>
          </form>

          {/* Existing rooms */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">已有房间列表（持久化于 MySQL）</span>
              <span className="text-[11px] text-slate-400">
                {query ? `${visibleRooms.length}/${rooms.length} 个房间` : `${rooms.length} 个房间`}
              </span>
            </div>

            {/* Search */}
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-300" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索房间名称或 ID..."
                className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-8 pr-3 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 text-slate-300 transition hover:bg-slate-100 hover:text-slate-600"
                  title="清空搜索"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="subtle-scroll max-h-60 space-y-1.5 overflow-y-auto pr-1">
              {loading && rooms.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">正在加载房间...</div>
              ) : visibleRooms.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">
                  {query ? '未找到匹配的房间' : '还没有房间，创建一个吧'}
                </div>
              ) : (
                visibleRooms.map((r) => {
                  const active = r.roomId === currentRoomId;
                  return (
                    <React.Fragment key={r.roomId}>
                      <div
                        onClick={() => handleRoomClick(r)}
                        className={`group flex cursor-pointer items-center justify-between rounded-xl px-3.5 py-2.5 transition ${
                          active
                            ? 'bg-blue-50/90 ring-1 ring-blue-200'
                            : 'bg-slate-50/70 hover:bg-slate-100/80'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            {r.hasPassword && <Lock className="h-3 w-3 shrink-0 text-amber-500" />}
                            <span className="truncate text-sm font-medium text-slate-800">{r.name}</span>
                            {active && (
                              <span className="rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-medium text-white">
                                当前
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-3 font-mono text-[11px] text-slate-400">
                            <span>{r.roomId}</span>
                            <span>seq #{r.latestSeq}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-xs text-slate-600 ring-1 ring-slate-200/80">
                            <Users className="h-3 w-3 text-slate-400" />
                            {r.onlineCount}
                          </span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              openPrompt(r.hasPassword ? 'manage' : 'claim', r);
                            }}
                            className={`rounded-lg p-1 transition hover:bg-amber-50 hover:text-amber-600 ${
                              r.hasPassword ? 'text-amber-400' : 'text-slate-300'
                            }`}
                            title={r.hasPassword ? '修改/解除房间密码' : '设置房间密码（成为房主）'}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </button>
                          {!active && (
                            <button
                              onClick={(e) => handleDelete(e, r)}
                              className="rounded-lg p-1 text-slate-300 opacity-0 transition hover:bg-rose-50 hover:text-rose-600 group-hover:opacity-100"
                              title="删除房间"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                        </div>
                      </div>

                      {/* Inline password prompt panel */}
                      {prompt?.roomId === r.roomId && (
                        <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3">
                          <div className="flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-500">
                            <KeyRound className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
                            <span>{PROMPT_HINTS[prompt.mode]}</span>
                          </div>

                          {(prompt.mode === 'join' || prompt.mode === 'claim' || prompt.mode === 'manage' || prompt.mode === 'delete') && (
                            <input
                              autoFocus
                              value={promptPwd}
                              onChange={(e) => setPromptPwd(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void submitPrompt();
                                if (e.key === 'Escape') closePrompt();
                              }}
                              type="password"
                              maxLength={64}
                              placeholder={
                                prompt.mode === 'manage' ? '当前密码' : prompt.mode === 'claim' ? '新房间密码' : '房间密码'
                              }
                              className={pwdInputClass}
                            />
                          )}
                          {prompt.mode === 'manage' && (
                            <input
                              value={promptNewPwd}
                              onChange={(e) => setPromptNewPwd(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void submitPrompt();
                                if (e.key === 'Escape') closePrompt();
                              }}
                              type="password"
                              maxLength={64}
                              placeholder="新密码（留空则解除锁定）"
                              className={pwdInputClass}
                            />
                          )}

                          {promptError && <div className="text-[11px] text-rose-600">{promptError}</div>}

                          <div className="flex justify-end gap-2">
                            <button
                              onClick={closePrompt}
                              className="rounded-xl bg-white px-3 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 transition hover:bg-slate-100"
                            >
                              取消
                            </button>
                            <button
                              onClick={() => void submitPrompt()}
                              disabled={promptBusy}
                              className={`rounded-xl px-3 py-1.5 text-xs font-medium text-white transition disabled:opacity-60 ${
                                prompt.mode === 'delete' || prompt.mode === 'deleteUnlocked'
                                  ? 'bg-rose-600 hover:bg-rose-700'
                                  : 'bg-blue-600 hover:bg-blue-700'
                              }`}
                            >
                              {promptBusy
                                ? '处理中...'
                                : prompt.mode === 'join'
                                  ? '进入房间'
                                  : prompt.mode === 'delete' || prompt.mode === 'deleteUnlocked'
                                    ? '确认删除'
                                    : prompt.mode === 'claim'
                                      ? '设置密码'
                                      : prompt.mode === 'manage' && !promptNewPwd.trim()
                                        ? '解除锁定'
                                        : '修改密码'}
                            </button>
                          </div>
                        </div>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
