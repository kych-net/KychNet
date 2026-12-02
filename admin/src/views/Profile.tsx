import { useState, type FormEvent } from "react";
import { api, avatarUrl, isStepUpRequired, type GitToken, type User } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, useConfirm, useToast } from "../ui/primitives";
import { SshKeys } from "./SshKeys";
import { StepUpDialog } from "./StepUp";
import { SecretRow, Table, errMsg, fmtDate, useDirtyGuard, type Column } from "./common";

type Props = {
  user: User;
  onUserChange: (user: User) => void;
};

export function Profile({ user, onUserChange }: Props) {
  const toast = useToast();
  const confirm = useConfirm();
  const [busyTokenId, setBusyTokenId] = useState<string | null>(null);
  // 通行密钥与 TOTP 各自独立 busy：连点会发两次请求，后到的 secret 会覆盖先到的。
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [totpBusy, setTotpBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [avatarUrlInput, setAvatarUrlInput] = useState(user.avatar_url ?? "");
  const [avatarFailed, setAvatarFailed] = useState(false);

  // 头像链接是这里唯一的未保存表单；其余动作点击即生效。
  const avatarDirty = avatarUrlInput.trim() !== (user.avatar_url ?? "");
  useDirtyGuard(avatarDirty, "头像链接有未保存的改动，离开将丢失。确定离开吗？", "未保存的改动");

  const [totpSecret, setTotpSecret] = useState("");
  const [totpUrl, setTotpUrl] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const tokensRes = useResource<GitToken[]>(() => api.gitTokens().then((data) => data.items));
  const [tokenName, setTokenName] = useState("");
  // 新令牌明文只在创建响应里出现：一次性常驻展示，直到创建下一个。
  const [newToken, setNewToken] = useState("");

  function requestStepUp(action: () => Promise<void>) {
    setPendingAction(() => action);
    setStepUpOpen(true);
  }

  async function createToken(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await api.createGitToken(tokenName);
      tokensRes.setData((previous) => [result.item, ...(previous ?? [])]);
      setNewToken(result.token);
      setTokenName("");
      toast("令牌已创建，请立即复制保存，之后无法再次查看", "ok");
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setSaving(false);
    }
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(newToken);
      toast("令牌已复制", "ok");
    } catch {
      toast("复制失败，请手动选择令牌文本", "danger");
    }
  }

  async function revokeToken(id: string, name: string) {
    if (
      !(await confirm(`吊销令牌「${name}」？使用该令牌的 Git 客户端将立即失效。`, {
        title: "吊销令牌",
        okLabel: "吊销",
        danger: true,
      }))
    ) {
      return;
    }
    setBusyTokenId(id);
    try {
      await api.revokeGitToken(id);
      tokensRes.setData((previous) => (previous ?? []).filter((item) => item.id !== id));
      toast("令牌已吊销", "ok");
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusyTokenId(null);
    }
  }

  async function saveAvatar() {
    setAvatarBusy(true);
    const value = avatarUrlInput.trim();
    try {
      const updated = await api.setAvatarUrl(value);
      onUserChange(updated);
      setAvatarUrlInput(updated.avatar_url ?? "");
      setAvatarFailed(false);
      toast(value ? "头像已更新" : "已恢复默认头像", "ok");
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setAvatarBusy(false);
    }
  }

  async function bindPasskey() {
    setPasskeyBusy(true);
    try {
      const started = await api.passkeySetup();
      const { startRegistration } = await import("@simplewebauthn/browser");
      // webauthn-rs 返回 { publicKey: {...} }，SimpleWebAuthn 需要里面的 publicKey 对象
      const options = started.options.publicKey ?? started.options;
      const credential = await startRegistration({ optionsJSON: options });
      await api.passkeySetupFinish(started.flow_id, credential);
      toast("通行密钥已绑定", "ok");
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(bindPasskey);
      else toast(errMsg(e), "danger");
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function setupTotp() {
    setTotpBusy(true);
    try {
      const result = await api.totpSetup();
      setTotpSecret(result.secret);
      setTotpUrl(result.otpauth_url);
      toast("请用认证器 App 添加该密钥，然后输入动态码确认", "ok");
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(setupTotp);
      else toast(errMsg(e), "danger");
    } finally {
      setTotpBusy(false);
    }
  }

  async function confirmTotp(event: FormEvent) {
    event.preventDefault();
    try {
      await api.totpConfirm(totpCode);
      toast("动态验证码已启用", "ok");
      setTotpSecret("");
      setTotpUrl("");
      setTotpCode("");
    } catch (e) {
      toast(errMsg(e), "danger");
    }
  }

  const initial = user.username.slice(0, 1).toUpperCase();
  const preview = !avatarFailed ? avatarUrl(avatarUrlInput) : null;
  const tokenColumns: Column<GitToken>[] = [
    { key: "name", head: "名称", render: (t) => <strong>{t.name}</strong> },
    { key: "used", head: "最近使用", render: (t) => fmtDate(t.last_used_at, "尚未使用") },
    {
      key: "actions",
      head: "操作",
      align: "right",
      width: "90px",
      render: (t) => (
        <Btn size="sm" variant="danger" disabled={busyTokenId === t.id} onClick={() => void revokeToken(t.id, t.name)}>
          {busyTokenId === t.id ? "吊销中…" : "吊销"}
        </Btn>
      ),
    },
  ];

  const accountPane = (
    <>
      <section className="card">
        <h2 className="card-title">头像与账号</h2>
        <div className="row" style={{ alignItems: "center" }}>
          <span className="avatar" style={{ width: 64, height: 64, fontSize: 24, cursor: "default", flex: "none" }} aria-hidden="true">
            {preview ? <img src={preview} alt="" onError={() => setAvatarFailed(true)} /> : initial}
          </span>
          <div className="grow" style={{ display: "grid", gap: 8, minWidth: 200 }}>
            <Lbl label="头像图片链接" hint="支持完整地址或以 / 开头的站内路径；留空则恢复默认头像。">
              <Inp value={avatarUrlInput}
                onChange={(e) => { setAvatarUrlInput(e.target.value); setAvatarFailed(false); }}
                placeholder="https://… 或 /图片/xxx.svg" maxLength={512} />
            </Lbl>
            <div className="row-tight">
              <Btn variant="primary" onClick={() => void saveAvatar()} disabled={avatarBusy || !avatarDirty}>
                {avatarBusy ? "保存中…" : "保存头像"}
              </Btn>
              {avatarDirty && <Badge tone="warn">未保存</Badge>}
            </div>
          </div>
        </div>
        <Lbl label="用户名"><Inp value={user.username} disabled /></Lbl>
      </section>

      <section className="card">
        <h2 className="card-title">两步验证</h2>
        <div className="spread">
          <div style={{ display: "grid", gap: 2 }}>
            <strong>通行密钥</strong>
            <span style={{ color: "var(--muted)", fontSize: 13 }}>用设备的生物识别或安全密钥验证身份。</span>
          </div>
          <Btn onClick={() => void bindPasskey()} disabled={passkeyBusy}>
            {passkeyBusy ? "绑定中…" : "绑定新通行密钥"}
          </Btn>
        </div>
        <div className="spread">
          <div style={{ display: "grid", gap: 2 }}>
            <strong>动态验证码（TOTP）</strong>
            <span style={{ color: "var(--muted)", fontSize: 13 }}>用认证器 App 生成 6 位动态码。</span>
          </div>
          {!totpSecret && (
            <Btn onClick={() => void setupTotp()} disabled={totpBusy}>
              {totpBusy ? "生成中…" : "生成 TOTP 密钥"}
            </Btn>
          )}
        </div>
        {totpSecret && (
          <div style={{ display: "grid", gap: 8 }}>
            <p style={{ margin: 0, fontSize: 13 }}>密钥：<code style={{ fontFamily: "var(--font-mono)" }}>{totpSecret}</code></p>
            <p style={{ margin: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--faint)", overflowWrap: "anywhere" }}>{totpUrl}</p>
            <form onSubmit={(e) => void confirmTotp(e)} className="row">
              <Inp value={totpCode} onChange={(e) => setTotpCode(e.target.value)}
                placeholder="6 位验证码" inputMode="numeric" style={{ width: 140 }} />
              <Btn variant="primary" type="submit">确认启用</Btn>
            </form>
          </div>
        )}
      </section>
    </>
  );

  const accessPane = (
    <>
      <section className="card">
        <h2 className="card-title">Git 访问令牌</h2>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>
          推送到 /git/&lt;项目&gt;.git 时需要令牌；克隆与拉取匿名即可。
        </p>
        <form onSubmit={(e) => void createToken(e)} className="row">
          <Lbl label="令牌名称">
            <Inp value={tokenName} onChange={(e) => setTokenName(e.target.value)}
              placeholder="令牌名称，如 笔记本" style={{ width: 220 }} />
          </Lbl>
          <Btn variant="primary" type="submit" disabled={saving || !tokenName.trim()}>
            {saving ? "创建中…" : "创建令牌"}
          </Btn>
        </form>
        {newToken && <SecretRow badge="新令牌 · 只显示一次" value={newToken} onCopy={copyToken} />}
      </section>
      {tokensRes.error && <ErrorState message={tokensRes.error} onRetry={tokensRes.retry} />}
      <Table columns={tokenColumns} rows={tokensRes.data ?? []} rowKey={(t) => t.id}
        loading={tokensRes.loading} empty="还没有令牌。创建一个令牌用于 Git 推送认证。" />
      <SshKeys embedded />
    </>
  );

  return (
    <div className="admin-view admin-scroll profile-layout" style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 360px), 1fr))", alignItems: "start" }}>
      <div style={{ display: "grid", gap: 12, minWidth: 0 }}>{accountPane}</div>
      <div style={{ display: "grid", gap: 12, minWidth: 0 }}>{accessPane}</div>
      <StepUpDialog
        open={stepUpOpen}
        onClose={() => { setStepUpOpen(false); setPendingAction(null); }}
        onSuccess={() => {
          setStepUpOpen(false);
          const action = pendingAction;
          setPendingAction(null);
          if (action) void action();
        }}
      />
    </div>
  );
}
