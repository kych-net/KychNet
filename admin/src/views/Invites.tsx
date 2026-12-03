import { useState, type FormEvent } from "react";
import { api, type Invite } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, Sel, useConfirm, useToast } from "../ui/primitives";
import { SecretRow, ResponsiveTable, errMsg, fmtDate, type Column } from "./common";

function inviteStatus(invite: Invite) {
  if (invite.revoked_at) return "已作废";
  if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) return "已过期";
  if (invite.used_count >= invite.max_uses) return "已用完";
  return "可用";
}

export function Invites() {
  const invites = useResource<Invite[]>(() => api.invites().then((r) => r.items));
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [maxUses, setMaxUses] = useState(1);
  const [expiresInDays, setExpiresInDays] = useState(7);
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // 最新生成的邀请码：一次性凭据，常驻展示直到下次生成，不随提示消失。
  const [createdCode, setCreatedCode] = useState("");

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const created = await api.createInvite(maxUses, expiresInDays);
      // 明文只在创建响应里出现，库里只有摘要：必须当场展示。
      setCreatedCode(created.code);
      toast("邀请码已生成", "ok");
      invites.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusy(false);
    }
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(createdCode);
      toast("邀请码已复制", "ok");
    } catch {
      toast("复制失败，请手动选择邀请码文本", "danger");
    }
  }

  async function revoke(invite: Invite) {
    if (
      !(await confirm(`作废邀请码「${invite.code_prefix}…」？作废后立即失效。`, {
        title: "作废邀请码",
        okLabel: "作废",
        danger: true,
      }))
    ) {
      return;
    }
    setBusyId(invite.id);
    try {
      await api.revokeInvite(invite.id);
      toast("邀请码已作废", "ok");
      invites.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusyId(null);
    }
  }

  const rows = (invites.data ?? []).filter(invite =>
    invite.code_prefix.toLowerCase().includes(search.trim().toLowerCase()) &&
    (!status || inviteStatus(invite) === status));
  const uses = (invite: Invite) => `${invite.used_count}/${invite.max_uses}`;
  const expiry = (invite: Invite) => fmtDate(invite.expires_at, "永不过期");
  const state = (invite: Invite) => <Badge tone={inviteStatus(invite) === "可用" ? "ok" : "warn"}>{inviteStatus(invite)}</Badge>;
  const actions = (invite: Invite) => !invite.revoked_at && (
    <details className="row-actions">
      <summary aria-label={`操作：${invite.code_prefix}`}>操作</summary>
      <Btn size="sm" variant="danger" disabled={busyId !== null} onClick={() => void revoke(invite)}>
        {busyId === invite.id ? "作废中…" : "作废邀请码"}
      </Btn>
    </details>
  );
  const columns: Column<Invite>[] = [
    { key: "prefix", head: "邀请码（前缀）", render: invite => <code>{invite.code_prefix}…</code> },
    { key: "uses", head: "使用", render: uses },
    { key: "expires", head: "过期", render: expiry },
    { key: "state", head: "状态", render: state },
    { key: "actions", head: "操作", width: "110px", render: actions },
  ];

  return (
    <div className="admin-view" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <form onSubmit={(e) => void create(e)} className="row" style={{ flex: "none" }}>
        <div className="row-tight">
          <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>邀请码</h2>
        </div>
        <Lbl label="使用次数">
          <Inp type="number" min={1} max={100} value={maxUses}
            onChange={(e) => setMaxUses(Number(e.target.value))} style={{ width: 110 }} />
        </Lbl>
        <Lbl label="有效期（天）">
          <Inp type="number" min={0} value={expiresInDays}
            onChange={(e) => setExpiresInDays(Number(e.target.value))} style={{ width: 110 }} />
        </Lbl>
        <Btn variant="primary" type="submit" disabled={busy}>{busy ? "生成中…" : "生成"}</Btn>
      </form>
      {createdCode && (
        <div style={{ flex: "none", display: "grid", gap: 8 }}>
          <SecretRow badge="只显示一次" value={createdCode} onCopy={copyCode} />
        </div>
      )}
      {invites.error && <ErrorState message={invites.error} onRetry={invites.retry} />}
      <div className="admin-filters">
        <Inp type="search" aria-label="搜索邀请码前缀" placeholder="搜索邀请码前缀" value={search} onChange={event => setSearch(event.target.value)} />
        <Sel aria-label="邀请码状态" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="">全部状态</option>
          {["可用", "已过期", "已用完", "已作废"].map(value => <option key={value}>{value}</option>)}
        </Sel>
      </div>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        summary={invite => <><code>{invite.code_prefix}…</code>{state(invite)}<span>已用 {uses(invite)}</span></>}
        details={invite => <><span>过期时间 {expiry(invite)}</span>{actions(invite)}</>}
        rowKey={(i) => i.id}
        loading={invites.loading}
        empty="没有符合条件的邀请码。"
      />
    </div>
  );
}
