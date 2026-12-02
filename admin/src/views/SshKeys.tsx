import { useState, type FormEvent, type ReactNode } from "react";
import { api, sshCloneTemplate, type GitSshKey } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, Modal, Txt, useConfirm, useToast } from "../ui/primitives";
import { Table, errMsg, fmtDate, type Column } from "./common";

/** SSH 公钥管理：独立视图满高表内滚；embedded 时随个人资料页的滚动列排版。 */
export function SshKeys({ embedded = false }: { embedded?: boolean }) {
  const keys = useResource<GitSshKey[]>(() => api.sshKeys().then((r) => r.items));
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function add(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await api.createSshKey(name.trim(), publicKey.trim());
      setName("");
      setPublicKey("");
      setAddOpen(false);
      toast("公钥已添加，可以用 SSH 推送或拉取仓库", "ok");
      keys.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusy(false);
    }
  }

  async function remove(item: GitSshKey) {
    if (
      !(await confirm(`撤销公钥「${item.name}」？使用该私钥的 SSH 客户端将立即失效。`, {
        title: "撤销公钥",
        okLabel: "撤销",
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
      toast(errMsg(e), "danger");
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
        <div style={{ display: "grid", gap: 2 }}>
          <strong>{k.name}</strong>
          <code style={{ fontSize: 12, color: "var(--faint)" }}>{k.fingerprint}</code>
        </div>
      ),
    },
    {
      key: "pub",
      head: "公钥",
      render: (k) => (
        <code title={k.public_key} style={{ display: "block", maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13, color: "var(--muted)" }}>
          {k.public_key}
        </code>
      ),
    },
    {
      key: "time",
      head: "创建 / 最近使用",
      render: (k) => (
        <div style={{ display: "grid", gap: 2, fontSize: 13, color: "var(--muted)" }}>
          <span>{new Date(k.created_at).toLocaleString()}</span>
          <span>{fmtDate(k.last_used_at, "从未使用")}</span>
        </div>
      ),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      width: "90px",
      render: (k) => (
        <Btn size="sm" variant="danger" disabled={busyId === k.id} onClick={() => void remove(k)}>
          {busyId === k.id ? "撤销中…" : "撤销"}
        </Btn>
      ),
    },
  ];

  const hint = (
    <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>
      用于 <code>git clone {sshCloneTemplate()}</code>。私钥只留在你的电脑，服务端只保存公钥和指纹。
    </p>
  );
  const addForm = (
    <form style={{ display: "grid", gap: 12 }} onSubmit={(e) => void add(e)}>
      <Lbl label="名称">
        <Inp value={name} onChange={(e) => setName(e.target.value)}
          placeholder="例如 MacBook 或 工作电脑" required maxLength={100} />
      </Lbl>
      <Lbl label="OpenSSH 公钥" hint={<>只接受一行 OpenSSH 公钥，不要粘贴 <code>id_ed25519</code> 私钥。</>}>
        <Txt value={publicKey} onChange={(e) => setPublicKey(e.target.value)}
          placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... 你的备注" rows={4} required />
      </Lbl>
      <div className="row">
        <Btn variant="primary" type="submit" disabled={busy || !name.trim() || !publicKey.trim()}>
          {busy ? "添加中…" : "添加公钥"}
        </Btn>
      </div>
    </form>
  );
  const table: ReactNode = (
    <Table columns={columns} rows={items} rowKey={(k) => k.id} loading={keys.loading} empty="还没有登记公钥。" />
  );

  if (embedded) {
    return (
      <div style={{ display: "grid", gap: 12 }}>
        <section className="card">
          <div className="spread">
            <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>SSH 公钥</h2>
            <Badge>{items.length}</Badge>
          </div>
          {keys.error && <ErrorState message={keys.error} onRetry={keys.retry} />}
          {hint}
          {addForm}
        </section>
        {table}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, height: "calc(100dvh - 76px)" }}>
      <div className="spread" style={{ flex: "none" }}>
        <div className="row-tight">
          <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>SSH 公钥</h2>
          <Badge>{items.length}</Badge>
        </div>
        <Btn variant="primary" onClick={() => setAddOpen(true)}>添加公钥</Btn>
      </div>
      {hint}
      {keys.error && <ErrorState message={keys.error} onRetry={keys.retry} />}
      {table}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} label="添加 SSH 公钥" wide>
        <h3 className="modal-title">添加 SSH 公钥</h3>
        {hint}
        {addForm}
      </Modal>
    </div>
  );
}
