import { useState } from "react";
import { api, type User } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, useConfirm, useToast } from "../ui/primitives";
import { Table, errMsg, type Column } from "./common";

export function Users() {
  const users = useResource<User[]>(() => api.users().then((r) => r.items));
  const toast = useToast();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function toggle(target: User) {
    // 禁用可逆但会让用户立即无法登录：先明确确认；启用则直接执行。
    if (
      !target.disabled &&
      !(await confirm(`禁用用户「${target.username}」？该用户将立即无法登录。`, {
        title: "禁用用户",
        okLabel: "禁用",
        danger: true,
      }))
    ) {
      return;
    }
    setBusyId(target.id);
    try {
      await api.setDisabled(target.id, !target.disabled);
      toast(target.disabled ? `已启用「${target.username}」` : `已禁用「${target.username}」`, "ok");
      users.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusyId(null);
    }
  }

  const columns: Column<User>[] = [
    { key: "name", head: "用户名", render: (u) => <strong>{u.username}</strong> },
    {
      key: "role",
      head: "角色",
      render: (u) => (u.is_admin ? <Badge tone="accent">管理员</Badge> : <Badge>成员</Badge>),
    },
    {
      key: "state",
      head: "状态",
      render: (u) => (u.disabled ? <Badge tone="danger">已禁用</Badge> : <Badge tone="ok">正常</Badge>),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      width: "90px",
      render: (u) => (
        <Btn
          size="sm"
          variant={u.disabled ? "default" : "danger"}
          onClick={() => void toggle(u)}
          disabled={busyId === u.id}
        >
          {busyId === u.id ? "处理中…" : u.disabled ? "启用" : "禁用"}
        </Btn>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, height: "calc(100dvh - 76px)" }}>
      <div className="spread" style={{ flex: "none" }}>
        <div className="row-tight">
          <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>账号列表</h2>
          <Badge>{(users.data ?? []).length}</Badge>
        </div>
      </div>
      {users.error && <ErrorState message={users.error} onRetry={users.retry} />}
      <Table
        columns={columns}
        rows={users.data ?? []}
        rowKey={(u) => u.id}
        loading={users.loading}
        empty="还没有其他用户。用户注册后会出现在这里，可在此启用或禁用账号。"
      />
    </div>
  );
}
