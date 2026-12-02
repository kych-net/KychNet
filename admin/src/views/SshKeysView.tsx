import { useState } from "react";
import { api, GitSshKey, sshCloneTemplate } from "../api";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useResource } from "@shared/hooks/useResource";
import { ErrorState } from "@shared/ui/States";

function fmt(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "从未使用";
}

export function SshKeysView() {
  const keys = useResource<GitSshKey[]>(() => api.sshKeys().then((result) => result.items));
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const { error, notice, setError, setNotice } = useFeedback();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function add(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      setError("");
      setNotice("");
      try {
        await api.createSshKey(name.trim(), publicKey.trim());
        setName("");
        setPublicKey("");
        setNotice("公钥已添加，可以用 SSH 推送或拉取仓库");
        keys.refresh();
      } catch (e) {
        setError((e as Error).message);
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
    setError("");
    setBusyId(item.id);
    try {
      await api.revokeSshKey(item.id);
      setNotice("公钥已撤销");
      keys.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  const items = keys.data ?? [];
  return (
    <section>
      <div className="ssh-header">
        <div>
          <h2>SSH 公钥</h2>
          <p className="hint">
            用于 <code>git clone {sshCloneTemplate()}</code>。
            私钥只留在你的电脑，服务端只保存公钥和指纹。
          </p>
        </div>
        <span className="ssh-count">{items.length}</span>
      </div>

      {error && <p className="error" role="alert">{error}</p>}
      {keys.error && <ErrorState message={keys.error} onRetry={keys.retry} />}
      {notice && <p className="notice" role="status">{notice}</p>}

      <form className="ssh-add" onSubmit={add}>
        <label>
          名称
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如 MacBook 或 工作电脑"
            required
            maxLength={100}
          />
        </label>
        <label>
          OpenSSH 公钥
          <textarea
            value={publicKey}
            onChange={(e) => setPublicKey(e.target.value)}
            placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... 你的备注"
            rows={4}
            required
          />
        </label>
        <p className="hint">
          只接受一行 OpenSSH 公钥，不要粘贴 <code>id_ed25519</code> 私钥。
        </p>
        <button type="submit" disabled={busy || !name.trim() || !publicKey.trim()}>
          添加公钥
        </button>
      </form>

      <div className="ssh-list">
        {items.length === 0 && !keys.loading ? (
          <p className="hint">还没有登记公钥。</p>
        ) : (
          items.map((item) => (
            <article className="ssh-card" key={item.id}>
              <div className="ssh-card-head">
                <div>
                  <strong>{item.name}</strong>
                  <span className="mono small">{item.fingerprint}</span>
                </div>
                <button
                  type="button"
                  className="danger-text"
                  disabled={busyId === item.id}
                  onClick={() => void remove(item)}
                >
                  {busyId === item.id ? "撤销中…" : "撤销"}
                </button>
              </div>
              <code className="ssh-public-key">{item.public_key}</code>
              <div className="ssh-meta">
                <span>创建于 {new Date(item.created_at).toLocaleString()}</span>
                <span>最近使用 {fmt(item.last_used_at)}</span>
              </div>
            </article>
          ))
        )}
      </div>
    </section>
  );
}
