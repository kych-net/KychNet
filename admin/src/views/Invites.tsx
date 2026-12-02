import { useState, type FormEvent } from "react";
import { api, type Invite } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, useConfirm, useToast } from "../ui/primitives";
import { SecretRow, Table, errMsg, type Column } from "./common";

export function Invites() {
  const invites = useResource<Invite[]>(() => api.invites().then((r) => r.items));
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

  const columns: Column<Invite>[] = [
    {
      key: "prefix",
      head: "邀请码（前缀）",
      render: (i) => (
        <code title="完整邀请码仅在生成时显示一次，之后无法恢复">{i.code_prefix}…</code>
      ),
    },
    { key: "uses", head: "使用", render: (i) => `${i.used_count}/${i.max_uses}` },
    { key: "expires", head: "过期", render: (i) => i.expires_at ?? "永不过期" },
    {
      key: "actions",
      head: "操作",
      align: "right",
      width: "90px",
      render: (i) =>
        i.revoked_at ? (
          <Badge tone="danger">已作废</Badge>
        ) : (
          <Btn size="sm" variant="danger" disabled={busyId === i.id} onClick={() => void revoke(i)}>
            {busyId === i.id ? "作废中…" : "作废"}
          </Btn>
        ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, height: "calc(100dvh - 76px)" }}>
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
      <Table
        columns={columns}
        rows={invites.data ?? []}
        rowKey={(i) => i.id}
        loading={invites.loading}
        empty="还没有邀请码。在上方设置使用次数与有效期后点「生成」，把生成的邀请码发给要邀请的人。"
      />
    </div>
  );
}
