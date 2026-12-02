import { useState } from "react";
import { api, User } from "../api";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useResource } from "@shared/hooks/useResource";
import { ErrorState } from "@shared/ui/States";

export function UsersView() {
  const users = useResource<User[]>(() => api.users().then((result) => result.items));
  const { error, setError } = useFeedback();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function toggle(target: User) {
    // 禁用是可逆的，但会影响用户立即无法登录；给一次明确确认。启用则直接执行。
    if (
      !target.disabled &&
      !(await confirm(`禁用用户「${target.username}」？该用户将立即无法登录。`, {
        title: "禁用用户",
        confirmLabel: "禁用",
        danger: true,
      }))
    ) {
      return;
    }
    setError("");
    setBusyId(target.id);
    try {
      await api.setDisabled(target.id, !target.disabled);
      users.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  const items = users.data ?? [];
  return (
    <section>
      <h2>用户</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {users.error && <ErrorState message={users.error} onRetry={users.retry} />}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>用户名</th>
              <th>角色</th>
              <th>状态</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.loading && items.length === 0 ? (
              <tr>
                <td colSpan={4} className="hint">
                  加载中…
                </td>
              </tr>
            ) : items.length === 0 && !users.loading ? (
              <tr>
                <td colSpan={4} className="hint">
                  还没有其他用户。用户注册后会出现在这里，可在此启用或禁用账号。
                </td>
              </tr>
            ) : null}
            {items.map((item) => (
              <tr key={item.id}>
                <td>{item.username}</td>
                <td>{item.is_admin ? "管理员" : "成员"}</td>
                <td>{item.disabled ? "已禁用" : "正常"}</td>
                <td>
                  <button
                    onClick={() => void toggle(item)}
                    disabled={busyId === item.id}
                  >
                    {busyId === item.id ? "处理中…" : item.disabled ? "启用" : "禁用"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}