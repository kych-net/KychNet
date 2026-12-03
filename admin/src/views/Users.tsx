import { useState } from "react";
import { api, type User } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Sel, useConfirm, useToast } from "../ui/primitives";
import { ResponsiveTable, errMsg, type Column } from "./common";

export function Users() {
  const users = useResource<User[]>(() => api.users().then((r) => r.items));
  const toast = useToast();
  const confirm = useConfirm();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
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

  const rows = (users.data ?? []).filter(user =>
    user.username.toLowerCase().includes(search.trim().toLowerCase()) &&
    (status === "all" || user.disabled === (status === "disabled")));
  const role = (user: User) => user.is_admin ? <Badge tone="accent">管理员</Badge> : <Badge>成员</Badge>;
  const state = (user: User) => user.disabled ? <Badge tone="danger">已禁用</Badge> : <Badge tone="ok">正常</Badge>;
  const actions = (user: User) => (
    <details className="row-actions">
      <summary aria-label={`操作：${user.username}`}>操作</summary>
      <Btn size="sm" variant={user.disabled ? "default" : "danger"}
        onClick={() => void toggle(user)} disabled={busyId !== null}>
        {busyId === user.id ? "处理中…" : user.disabled ? "启用账号" : "禁用账号"}
      </Btn>
    </details>
  );
  const columns: Column<User>[] = [
    { key: "name", head: "用户名", render: user => <strong>{user.username}</strong> },
    { key: "role", head: "角色", render: role },
    { key: "state", head: "状态", render: state },
    { key: "actions", head: "操作", width: "110px", render: actions },
  ];

  return (
    <div className="admin-view" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="admin-filters">
        <Inp type="search" aria-label="搜索用户名" placeholder="搜索用户名" value={search} onChange={event => setSearch(event.target.value)} />
        <Sel aria-label="账号状态" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="all">全部状态</option>
          <option value="active">正常</option>
          <option value="disabled">已禁用</option>
        </Sel>
      </div>
      {users.error && <ErrorState message={users.error} onRetry={users.retry} />}
      <ResponsiveTable
        columns={columns}
        rows={rows}
        summary={user => <><strong>{user.username}</strong>{state(user)}{role(user)}</>}
        details={user => <><span>账号 ID <code>{user.id}</code></span>{actions(user)}</>}
        rowKey={(u) => u.id}
        loading={users.loading}
        empty="没有符合条件的账号。"
      />
    </div>
  );
}
