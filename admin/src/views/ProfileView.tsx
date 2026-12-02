import { useEffect, useRef, useState, type FormEvent } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { api, avatarUrl, GitToken, isStepUpRequired, User } from "../api";
import { StepUpDialog } from "../components/StepUpDialog";
import { SshKeysView } from "./SshKeysView";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useResource } from "@shared/hooks/useResource";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Field, Input } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";

type Props = {
  user: User;
  onUserChange: (user: User) => void;
};

export function ProfileView({ user, onUserChange }: Props) {
  const toast = useToast();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const [busyTokenId, setBusyTokenId] = useState<string | null>(null);
  // 通行密钥与 TOTP 各自独立 busy：连点会发两次请求，后到的 secret 会覆盖先到的。
  const passkeyBusy = useBusy();
  const totpBusy = useBusy();
  const avatarBusy = useBusy();
  const narrow = useMediaQuery("(max-width: 860px)");
  const [avatarUrlInput, setAvatarUrlInput] = useState(user.avatar_url ?? "");
  const [avatarFailed, setAvatarFailed] = useState(false);

  // 头像链接是这里唯一的未保存表单；其余动作点击即生效。
  const { setGuard, setDirty: setGlobalDirty } = useNavigationGuard();
  const avatarDirty = avatarUrlInput.trim() !== (user.avatar_url ?? "");
  const avatarDirtyRef = useRef(false);
  avatarDirtyRef.current = avatarDirty;

  useEffect(() => {
    setGlobalDirty(avatarDirty);
  }, [avatarDirty, setGlobalDirty]);

  useEffect(() => {
    setGuard(async () => {
      if (!avatarDirtyRef.current) return true;
      return confirm("头像链接有未保存的改动，离开将丢失。确定离开吗？", {
        title: "未保存的改动",
        confirmLabel: "放弃改动并离开",
        cancelLabel: "继续编辑",
        danger: true,
      });
    });
    return () => setGuard(null);
  }, [setGuard, confirm]);

  useEffect(() => {
    if (!avatarDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [avatarDirty]);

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
    await run(async () => {
      try {
        const result = await api.createGitToken(tokenName);
        tokensRes.setData((previous) => [result.item, ...(previous ?? [])]);
        setNewToken(result.token);
        setTokenName("");
        toast("令牌已创建，请立即复制保存，之后无法再次查看", "ok");
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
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
        confirmLabel: "吊销",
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
      toast((e as Error).message, "danger");
    } finally {
      setBusyTokenId(null);
    }
  }

  async function saveAvatar() {
    await avatarBusy.run(async () => {
      const value = avatarUrlInput.trim();
      try {
        const updated = await api.setAvatarUrl(value);
        onUserChange(updated);
        setAvatarUrlInput(updated.avatar_url ?? "");
        setAvatarFailed(false);
        toast(value ? "头像已更新" : "已恢复默认头像", "ok");
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function bindPasskey() {
    await passkeyBusy.run(async () => {
      try {
        const started = await api.passkeySetup();
        // webauthn-rs 返回 { publicKey: {...} }，SimpleWebAuthn 需要里面的 publicKey 对象
        const options = started.options.publicKey ?? started.options;
        const credential = await startRegistration({ optionsJSON: options });
        await api.passkeySetupFinish(started.flow_id, credential);
        toast("通行密钥已绑定", "ok");
      } catch (e) {
        if (isStepUpRequired(e)) requestStepUp(bindPasskey);
        else toast((e as Error).message, "danger");
      }
    });
  }

  async function setupTotp() {
    await totpBusy.run(async () => {
      try {
        const result = await api.totpSetup();
        setTotpSecret(result.secret);
        setTotpUrl(result.otpauth_url);
        toast("请用认证器 App 添加该密钥，然后输入动态码确认", "ok");
      } catch (e) {
        if (isStepUpRequired(e)) requestStepUp(setupTotp);
        else toast((e as Error).message, "danger");
      }
    });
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
      toast((e as Error).message, "danger");
    }
  }

  const initial = user.username.slice(0, 1).toUpperCase();
  const tokenColumns: Column<GitToken>[] = [
    { key: "name", head: "名称", render: (t) => <strong>{t.name}</strong> },
    {
      key: "used",
      head: "最近使用",
      render: (t) => (t.last_used_at ? new Date(t.last_used_at).toLocaleString() : "尚未使用"),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      render: (t) => (
        <Button size="sm" variant="danger" disabled={busyTokenId === t.id} onClick={() => void revokeToken(t.id, t.name)}>
          {busyTokenId === t.id ? "吊销中…" : "吊销"}
        </Button>
      ),
    },
  ];

  const accountPane = (
    <>
      <Section title="头像与账号">
        <Card>
          <div className="k-row">
            <span className="k-avatar" style={{ width: 64, height: 64, fontSize: 24, cursor: "default" }} aria-hidden="true">
              {!avatarFailed && avatarUrl(avatarUrlInput) ? (
                <img
                  src={avatarUrl(avatarUrlInput) ?? undefined}
                  alt=""
                  onError={() => setAvatarFailed(true)}
                />
              ) : (
                initial
              )}
            </span>
            <div className="k-grow k-stack" style={{ gap: "var(--k-space-2)" }}>
              <Field label="头像图片链接" hint="支持完整地址或以 / 开头的站内路径；留空则恢复默认头像。">
                <Input
                  value={avatarUrlInput}
                  onChange={(event) => {
                    setAvatarUrlInput(event.target.value);
                    setAvatarFailed(false);
                  }}
                  placeholder="https://… 或 /图片/xxx.svg"
                  maxLength={512}
                />
              </Field>
              <div className="k-row">
                <Button variant="primary" onClick={() => void saveAvatar()} disabled={avatarBusy.busy || !avatarDirty}>
                  {avatarBusy.busy ? "保存中…" : "保存头像"}
                </Button>
                {avatarDirty && <Badge tone="warn">未保存</Badge>}
              </div>
            </div>
          </div>
          <Field label="用户名">
            <Input value={user.username} disabled />
          </Field>
        </Card>
      </Section>

      <Section title="两步验证">
        <Card>
          <div className="k-spread">
            <div className="k-stack" style={{ gap: 2 }}>
              <strong>通行密钥</strong>
              <span className="k-small k-muted">用设备的生物识别或安全密钥验证身份。</span>
            </div>
            <Button onClick={() => void bindPasskey()} disabled={passkeyBusy.busy}>
              {passkeyBusy.busy ? "绑定中…" : "绑定新通行密钥"}
            </Button>
          </div>
          <div className="k-spread">
            <div className="k-stack" style={{ gap: 2 }}>
              <strong>动态验证码（TOTP）</strong>
              <span className="k-small k-muted">用认证器 App 生成 6 位动态码。</span>
            </div>
            {!totpSecret && (
              <Button onClick={() => void setupTotp()} disabled={totpBusy.busy}>
                {totpBusy.busy ? "生成中…" : "生成 TOTP 密钥"}
              </Button>
            )}
          </div>
          {totpSecret && (
            <div className="k-stack" style={{ gap: "var(--k-space-2)" }}>
              <p className="k-small">密钥：<code className="k-mono">{totpSecret}</code></p>
              <p className="k-mono k-xs k-faint" style={{ overflowWrap: "anywhere" }}>{totpUrl}</p>
              <form onSubmit={(e) => void confirmTotp(e)} className="k-row">
                <Input
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="6 位验证码"
                  inputMode="numeric"
                  style={{ width: 140 }}
                />
                <Button variant="primary" type="submit">确认启用</Button>
              </form>
            </div>
          )}
        </Card>
      </Section>
    </>
  );

  const accessPane = (
    <>
      <Section title="Git 访问令牌">
        {tokensRes.error && <ErrorState message={tokensRes.error} onRetry={tokensRes.retry} />}
        <Card>
          <p className="k-small k-muted">
            推送到 /git/&lt;项目&gt;.git 时需要令牌；克隆与拉取匿名即可。
          </p>
          <form onSubmit={(e) => void createToken(e)} className="k-row">
            <Field label="令牌名称">
              <Input
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                placeholder="令牌名称，如 笔记本"
              />
            </Field>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? "创建中…" : "创建令牌"}
            </Button>
          </form>
          {newToken && (
            <div className="k-row">
              <Badge tone="accent">新令牌 · 只显示一次</Badge>
              <code className="k-mono" style={{ overflowWrap: "anywhere" }}>{newToken}</code>
              <Button size="sm" onClick={() => void copyToken()}>复制</Button>
            </div>
          )}
        </Card>
        <DataTable
          columns={tokenColumns}
          rows={tokensRes.data ?? []}
          rowKey={(t) => t.id}
          loading={tokensRes.loading}
          empty="还没有令牌。创建一个令牌用于 Git 推送认证。"
        />
      </Section>

      <SshKeysView embedded />
    </>
  );

  return (
    <div className="k-view">
      {narrow ? (
        <div className="k-scroll">
          <div className="k-stack">
            {accountPane}
            {accessPane}
          </div>
        </div>
      ) : (
        <div className="k-split">
          <div className="k-pane k-scroll-y">
            <div className="k-stack">{accountPane}</div>
          </div>
          <div className="k-pane k-scroll-y">
            <div className="k-stack">{accessPane}</div>
          </div>
        </div>
      )}

      <StepUpDialog
        open={stepUpOpen}
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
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