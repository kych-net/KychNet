import { useState, type FormEvent } from "react";
import { api, GitSshKey, sshCloneTemplate } from "../api";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useResource } from "@shared/hooks/useResource";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Field, Input, Textarea } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";
import { Dialog } from "@shared/ui/Dialog";

function fmt(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "从未使用";
}

/** SSH 公钥管理：独立视图满高表内滚；embedded 时随个人资料页的滚动列排版。 */
export function SshKeysView({ embedded = false }: { embedded?: boolean }) {
  const keys = useResource<GitSshKey[]>(() => api.sshKeys().then((result) => result.items));
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const toast = useToast();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function add(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      try {
        await api.createSshKey(name.trim(), publicKey.trim());
        setName("");
        setPublicKey("");
        setAddOpen(false);
        toast("公钥已添加，可以用 SSH 推送或拉取仓库", "ok");
        keys.refresh();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function remove(item: GitSshKey) {
    if (
      !(await confirm(`撤销公钥「${item.name}」？使用该私钥的 SSH 客户端将立即失效。`, {
        title: "撤销公钥",
        confirmLabel: "撤销",
        danger: true,
      }))
    ) {
      return;
    }
    setBusyId(item.id);
    try {
      await api.revokeSshKey(item.id);
      toast("公钥已撤销", "ok");
      keys.refresh();
    } catch (e) {
      toast((e as Error).message, "danger");
    } finally {
      setBusyId(null);
    }
  }

  const items = keys.data ?? [];
  const columns: Column<GitSshKey>[] = [
    {
      key: "name",
      head: "名称",
      render: (k) => (
        <div className="k-stack" style={{ gap: 2 }}>
          <strong>{k.name}</strong>
          <span className="k-mono k-xs k-faint">{k.fingerprint}</span>
        </div>
      ),
    },
    {
      key: "pub",
      head: "公钥",
      render: (k) => (
        <code className="k-xs k-muted k-truncate" title={k.public_key} style={{ display: "block", maxWidth: 280 }}>
          {k.public_key}
        </code>
      ),
    },
    {
      key: "time",
      head: "创建 / 最近使用",
      render: (k) => (
        <div className="k-stack k-small k-muted" style={{ gap: 2 }}>
          <span>{new Date(k.created_at).toLocaleString()}</span>
          <span>{fmt(k.last_used_at)}</span>
        </div>
      ),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      render: (k) => (
        <Button size="sm" variant="danger" disabled={busyId === k.id} onClick={() => void remove(k)}>
          {busyId === k.id ? "撤销中…" : "撤销"}
        </Button>
      ),
    },
  ];

  const hint = (
    <p className="k-small k-muted">
      用于 <code>git clone {sshCloneTemplate()}</code>。私钥只留在你的电脑，服务端只保存公钥和指纹。
    </p>
  );
  const addForm = (
    <form className="k-stack" onSubmit={(e) => void add(e)}>
      <Field label="名称">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如 MacBook 或 工作电脑"
          required
          maxLength={100}
        />
      </Field>
      <Field label="OpenSSH 公钥" hint={<>只接受一行 OpenSSH 公钥，不要粘贴 <code>id_ed25519</code> 私钥。</>}>
        <Textarea
          value={publicKey}
          onChange={(e) => setPublicKey(e.target.value)}
          placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... 你的备注"
          rows={4}
          required
        />
      </Field>
      <div className="k-row">
        <Button variant="primary" type="submit" disabled={busy || !name.trim() || !publicKey.trim()}>
          {busy ? "添加中…" : "添加公钥"}
        </Button>
      </div>
    </form>
  );
  const table = (
    <DataTable
      columns={columns}
      rows={items}
      rowKey={(k) => k.id}
      loading={keys.loading}
      empty="还没有登记公钥。"
    />
  );

  if (embedded) {
    return (
      <Section title="SSH 公钥" extra={<Badge>{items.length}</Badge>}>
        {keys.error && <ErrorState message={keys.error} onRetry={keys.retry} />}
        <Card>
          {hint}
          {addForm}
        </Card>
        {table}
      </Section>
    );
  }

  return (
    <div className="k-view">
      <div className="k-view-bar">
        <h2 style={{ fontSize: "var(--k-font-lg)" }}>SSH 公钥</h2>
        <Badge>{items.length}</Badge>
        <span className="k-grow" />
        <Button variant="primary" onClick={() => setAddOpen(true)}>添加公钥</Button>
      </div>
      <div className="k-view-bar">{hint}</div>
      {keys.error && <ErrorState message={keys.error} onRetry={keys.retry} />}
      {table}
      <Dialog open={addOpen} onClose={() => setAddOpen(false)} label="添加 SSH 公钥" wide>
        <h3 className="k-dialog-title">添加 SSH 公钥</h3>
        {hint}
        {addForm}
      </Dialog>
    </div>
  );
}