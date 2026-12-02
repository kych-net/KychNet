import { useState, type FormEvent } from "react";
import { api, Invite } from "../api";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useResource } from "@shared/hooks/useResource";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Field, Input } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";

export function InvitesView() {
  const invites = useResource<Invite[]>(() => api.invites().then((result) => result.items));
  const [maxUses, setMaxUses] = useState(1);
  const [expiresInDays, setExpiresInDays] = useState(7);
  const toast = useToast();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);
  // 最新生成的邀请码：一次性凭据，常驻展示直到下次生成，不随提示消失。
  const [createdCode, setCreatedCode] = useState("");

  async function create(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      try {
        const created = await api.createInvite(maxUses, expiresInDays);
        // 明文只在创建响应里出现，库里只有摘要：必须当场展示。
        setCreatedCode(created.code);
        toast("邀请码已生成", "ok");
        invites.refresh();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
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
        confirmLabel: "作废",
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
      toast((e as Error).message, "danger");
    } finally {
      setBusyId(null);
    }
  }

  const columns: Column<Invite>[] = [
    {
      key: "prefix",
      head: "邀请码（前缀）",
      render: (i) => (
        <span className="k-mono" title="完整邀请码仅在生成时显示一次，之后无法恢复">
          {i.code_prefix}…
        </span>
      ),
    },
    { key: "uses", head: "使用", render: (i) => `${i.used_count}/${i.max_uses}` },
    { key: "expires", head: "过期", render: (i) => i.expires_at ?? "永不过期" },
    {
      key: "actions",
      head: "操作",
      align: "right",
      render: (i) =>
        i.revoked_at ? (
          <Badge tone="danger">已作废</Badge>
        ) : (
          <Button size="sm" variant="danger" disabled={busyId === i.id} onClick={() => void revoke(i)}>
            {busyId === i.id ? "作废中…" : "作废"}
          </Button>
        ),
    },
  ];

  return (
    <div className="k-stack">
      {invites.error && <ErrorState message={invites.error} onRetry={invites.retry} />}
      <Section title="生成邀请码">
        <Card>
          <form onSubmit={(e) => void create(e)} className="k-row">
            <Field label="使用次数">
              <Input
                type="number"
                min={1}
                max={100}
                value={maxUses}
                onChange={(e) => setMaxUses(Number(e.target.value))}
                style={{ width: 110 }}
              />
            </Field>
            <Field label="有效期（天）">
              <Input
                type="number"
                min={0}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(Number(e.target.value))}
                style={{ width: 110 }}
              />
            </Field>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? "生成中…" : "生成"}
            </Button>
          </form>
          {createdCode && (
            <div className="k-row">
              <Badge tone="accent">只显示一次</Badge>
              <code className="k-mono" style={{ overflowWrap: "anywhere" }}>{createdCode}</code>
              <Button size="sm" onClick={() => void copyCode()}>复制</Button>
            </div>
          )}
        </Card>
      </Section>
      <Section title="邀请码列表">
        <DataTable
          columns={columns}
          rows={invites.data ?? []}
          rowKey={(i) => i.id}
          loading={invites.loading}
          empty="还没有邀请码。在上方设置使用次数与有效期后点「生成」，把生成的邀请码发给要邀请的人。"
        />
      </Section>
    </div>
  );
}