import React, { useEffect, useState } from 'react';
import { Plus, Users, X, ArrowRight, Layers, Trash2 } from 'lucide-react';
import type { RoomMeta } from '../protocol/types';

interface RoomModalProps {
  open: boolean;
  currentRoomId: string;
  userName: string;
  onClose: () => void;
  onSelectRoom: (roomId: string) => void;
  onChangeUserName: (name: string) => void;
}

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
  const [nickInput, setNickInput] = useState(userName);
  const [loading, setLoading] = useState(false);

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

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newRoomName.trim() || `讨论室 ${rooms.length + 1}`;
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (res.ok) {
      const created = (await res.json()) as RoomMeta;
      setNewRoomName('');
      onSelectRoom(created.roomId);
      onClose();
    }
  };

  const handleDelete = async (e: React.MouseEvent, roomId: string) => {
    e.stopPropagation();
    if (roomId === currentRoomId) return;
    await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
    void fetchRooms();
  };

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
            <div className="flex gap-2">
              <input
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
                placeholder="输入房间名称，例如：架构评审会"
                className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-blue-700"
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
              <span className="text-[11px] text-slate-400">{rooms.length} 个房间</span>
            </div>

            <div className="subtle-scroll max-h-60 space-y-1.5 overflow-y-auto pr-1">
              {loading && rooms.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">正在加载房间...</div>
              ) : (
                rooms.map((r) => {
                  const active = r.roomId === currentRoomId;
                  return (
                    <div
                      key={r.roomId}
                      onClick={() => {
                        onSelectRoom(r.roomId);
                        onClose();
                      }}
                      className={`group flex cursor-pointer items-center justify-between rounded-xl px-3.5 py-2.5 transition ${
                        active
                          ? 'bg-blue-50/90 ring-1 ring-blue-200'
                          : 'bg-slate-50/70 hover:bg-slate-100/80'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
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
                        {!active && (
                          <button
                            onClick={(e) => handleDelete(e, r.roomId)}
                            className="rounded-lg p-1 text-slate-300 opacity-0 transition hover:bg-rose-50 hover:text-rose-600 group-hover:opacity-100"
                            title="删除房间"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                    </div>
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
