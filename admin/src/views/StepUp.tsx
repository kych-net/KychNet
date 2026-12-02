import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { Btn, Inp, Lbl, Modal, Tabs } from "../ui/primitives";

/**
 * 二次验证（step-up）对话框：TOTP 或通行密钥。
 * 验证成功后 5 分钟内有效；验证进行中不允许 Esc / 遮罩关闭。
 */
export function StepUpDialog(props: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const { open, onSuccess } = props;
  const [method, setMethod] = useState<"totp" | "passkey">("totp");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 父组件每次渲染都会传新的内联 onClose；用 ref 保持关闭回调稳定，
  // 让 Modal 的焦点管理 effect 只随 open 变化。
  const openRef = useRef(open);
  const busyRef = useRef(busy);
  const onCloseRef = useRef(props.onClose);
  openRef.current = open;
  busyRef.current = busy;
  onCloseRef.current = props.onClose;

  useEffect(() => {
    if (open) {
      setCode("");
      setError("");
      setBusy(false);
    }
  }, [open]);

  function handleClose() {
    if (!busyRef.current) onCloseRef.current();
  }

  async function confirmTotp(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api.stepUpTotp(code);
      if (openRef.current) onSuccess();
    } catch (e) {
      if (openRef.current) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmPasskey() {
    setError("");
    setBusy(true);
    try {
      const started = await api.stepUpPasskeyStart();
      const { startAuthentication } = await import("@simplewebauthn/browser");
      // webauthn-rs 返回 { publicKey: {...} }，SimpleWebAuthn 需要里面的 publicKey 对象
      const options = started.options.publicKey ?? started.options;
      const credential = await startAuthentication({ optionsJSON: options });
      await api.stepUpPasskeyFinish(started.flow_id, credential);
      if (openRef.current) onSuccess();
    } catch (e) {
      if (openRef.current) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={handleClose} label="重新验证身份">
      <h3 className="modal-title">重新验证身份</h3>
      <p className="modal-msg">执行敏感操作前需要确认是你本人；验证成功后 5 分钟内有效。</p>
      <Tabs
        items={[
          { key: "totp", label: "动态验证码" },
          { key: "passkey", label: "通行密钥" },
        ]}
        value={method}
        onChange={setMethod}
        label="验证方式"
      />
      {method === "totp" ? (
        <form onSubmit={(e) => void confirmTotp(e)} style={{ display: "grid", gap: 12 }}>
          <Lbl label="6 位验证码">
            <Inp value={code} onChange={(e) => setCode(e.target.value)}
              inputMode="numeric" autoComplete="one-time-code" required autoFocus />
          </Lbl>
          <div className="modal-acts">
            <Btn onClick={handleClose} disabled={busy}>取消</Btn>
            <Btn type="submit" variant="primary" disabled={busy}>{busy ? "验证中…" : "确认"}</Btn>
          </div>
        </form>
      ) : (
        <div className="modal-acts">
          <Btn onClick={handleClose} disabled={busy}>取消</Btn>
          <Btn variant="primary" onClick={() => void confirmPasskey()} disabled={busy}>
            {busy ? "验证中…" : "使用通行密钥确认"}
          </Btn>
        </div>
      )}
      {error && <p className="state state-error" role="alert">{error}</p>}
    </Modal>
  );
}
