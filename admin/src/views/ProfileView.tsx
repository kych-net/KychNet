import { useEffect, useRef, useState } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { api, avatarUrl, GitToken, isStepUpRequired, User } from "../api";
import { StepUpDialog } from "../components/StepUpDialog";
import { SshKeysView } from "./SshKeysView";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useResource } from "@shared/hooks/useResource";
import { ErrorState } from "@shared/ui/States";

type Props = {
  user: User;
  onUserChange: (user: User) => void;
};

export function ProfileView({ user, onUserChange }: Props) {
  const { error, notice, setError, setNotice } = useFeedback();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const [busyTokenId, setBusyTokenId] = useState<string | null>(null);
  // 通行密钥与 TOTP 各自独立 busy：连点会发两次请求，后到的 secret 会覆盖先到的。
  const passkeyBusy = useBusy();
  const totpBusy = useBusy();

  const avatarBusy = useBusy();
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
  const tokens = tokensRes.data ?? [];
  const [tokenName, setTokenName] = useState("");
  const [newToken, setNewToken] = useState("");

  async function createToken(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      setError("");
      try {
        const result = await api.createGitToken(tokenName);
        tokensRes.setData((previous) => [result.item, ...(previous ?? [])]);
        setNewToken(result.token);
        setTokenName("");
        setNotice("令牌已创建，请立即复制保存，之后无法再次查看");
      } catch (e) {
        setError((e as Error).message);
      }
    });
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
    setError("");
    setBusyTokenId(id);
    try {
      await api.revokeGitToken(id);
      tokensRes.setData((previous) => (previous ?? []).filter((item) => item.id !== id));
      setNotice("令牌已吊销");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyTokenId(null);
    }
  }

  const initial = user.username.slice(0, 1).toUpperCase();

  async function saveAvatar() {
    await avatarBusy.run(async () => {
      setError("");
      const value = avatarUrlInput.trim();
      try {
        const updated = await api.setAvatarUrl(value);
        onUserChange(updated);
        setAvatarUrlInput(updated.avatar_url ?? "");
        setAvatarFailed(false);
        setNotice(value ? "头像已更新" : "已恢复默认头像");
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function bindPasskey() {
    await passkeyBusy.run(async () => {
      setError("");
      try {
        const started = await api.passkeySetup();
        // webauthn-rs 返回 { publicKey: {...} }，SimpleWebAuthn 需要里面的 publicKey 对象
        const options = started.options.publicKey ?? started.options;
        const credential = await startRegistration({ optionsJSON: options });
        await api.passkeySetupFinish(started.flow_id, credential);
        setNotice("通行密钥已绑定");
      } catch (e) {
        if (isStepUpRequired(e)) {
          setError("");
          setPendingAction(() => bindPasskey);
          setStepUpOpen(true);
        } else {
          setError((e as Error).message);
        }
      }
    });
  }

  async function setupTotp() {
    await totpBusy.run(async () => {
      setError("");
      try {
        const result = await api.totpSetup();
        setTotpSecret(result.secret);
        setTotpUrl(result.otpauth_url);
        setNotice("请用认证器 App 添加该密钥,然后输入动态码确认");
      } catch (e) {
        if (isStepUpRequired(e)) {
          setError("");
          setPendingAction(() => setupTotp);
          setStepUpOpen(true);
        } else {
          setError((e as Error).message);
        }
      }
    });
  }

  async function confirmTotp(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    try {
      await api.totpConfirm(totpCode);
      setNotice("动态验证码已启用");
      setTotpSecret("");
      setTotpUrl("");
      setTotpCode("");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <section>
      <h2>用户设置</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      <div className="avatar-preview">
        <div className="avatar avatar-large">
          {!avatarFailed && avatarUrl(avatarUrlInput) ? (
            <img
              className="avatar-img"
              src={avatarUrl(avatarUrlInput) ?? undefined}
              alt=""
              onError={() => setAvatarFailed(true)}
            />
          ) : (
            initial
          )}
        </div>
        <div className="avatar-link">
          <label>
            头像图片链接
            <input
              value={avatarUrlInput}
              onChange={(event) => {
                setAvatarUrlInput(event.target.value);
                setAvatarFailed(false);
              }}
              placeholder="https://… 或 /图片/xxx.svg"
              maxLength={512}
            />
          </label>
          <div className="row align">
            <button type="button" onClick={() => void saveAvatar()} disabled={avatarBusy.busy}>
              {avatarBusy.busy ? "保存中…" : "保存头像"}
            </button>
            <p className="hint">支持完整地址或以 / 开头的站内路径；留空则恢复默认头像。</p>
          </div>
        </div>
      </div>

      <label>
        用户名
        <input value={user.username} disabled />
      </label>

      <h3>通行密钥</h3>
      <button onClick={() => void bindPasskey()} disabled={passkeyBusy.busy}>
        {passkeyBusy.busy ? "绑定中…" : "绑定新通行密钥"}
      </button>

      <h3>动态验证码</h3>
      {totpSecret ? (
        <>
          <p>
            密钥: <span className="mono">{totpSecret}</span>
          </p>
          <p className="mono small">{totpUrl}</p>
          <form onSubmit={confirmTotp} className="row align">
            <input
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              placeholder="6 位验证码"
              inputMode="numeric"
            />
            <button type="submit">确认启用</button>
          </form>
        </>
      ) : (
        <button onClick={() => void setupTotp()} disabled={totpBusy.busy}>
          {totpBusy.busy ? "生成中…" : "生成 TOTP 密钥"}
        </button>
      )}

      <h3>Git 访问令牌</h3>
      {tokensRes.error && <ErrorState message={tokensRes.error} onRetry={tokensRes.retry} />}
      <p className="hint">
        推送到 /git/&lt;项目&gt;.git 时需要令牌；克隆与拉取匿名即可。
      </p>
      <form onSubmit={createToken} className="row align">
        <input
          value={tokenName}
          onChange={(e) => setTokenName(e.target.value)}
          placeholder="令牌名称，如 笔记本"
        />
        <button type="submit" disabled={busy}>
          {busy ? "创建中…" : "创建令牌"}
        </button>
      </form>
      {newToken && (
        <p>
          新令牌: <span className="mono">{newToken}</span>
        </p>
      )}
      {tokens.length > 0 && (
        <ul className="token-list">
          {tokens.map((token) => (
            <li key={token.id}>
              <span>
                {token.name}
                <span className="hint">
                  {" "}
                  {token.last_used_at
                    ? `最近使用 ${new Date(token.last_used_at).toLocaleString()}`
                    : "尚未使用"}
                </span>
              </span>
              <button
                className="danger"
                disabled={busyTokenId === token.id}
                onClick={() => void revokeToken(token.id, token.name)}
              >
                {busyTokenId === token.id ? "吊销中…" : "吊销"}
              </button>
            </li>
          ))}
        </ul>
      )}

      <SshKeysView />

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
          if (action) {
            void action();
          }
        }}
      />
    </section>
  );
}
