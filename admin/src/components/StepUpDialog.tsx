import { useCallback, useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { Button, Field, Input } from "@shared/ui/controls";
import { Dialog } from "@shared/ui/Dialog";
import { Tabs } from "@shared/ui/Tabs";
import { api } from "../api";

type Props = {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
};

export function StepUpDialog({ open, onClose, onSuccess }: Props) {
  const [method, setMethod] = useState<"totp" | "passkey">("totp");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 父组件每次渲染都会传新的内联 onClose；用 ref 保持关闭回调稳定，
  // 让 Dialog 的焦点管理 effect 只随 open 变化。
  const onCloseRef = useRef(onClose);
  const openRef = useRef(open);
  const busyRef = useRef(busy);
  onCloseRef.current = onClose;
  openRef.current = open;
  busyRef.current = busy;

  useEffect(() => {
    if (open) {
      setCode("");
      setError("");
      setBusy(false);
    }
  }, [open]);

  // 验证进行中不允许 Esc / 遮罩关闭，与旧模态语义一致。
  const handleClose = useCallback(() => {
    if (!busyRef.current) onCloseRef.current();
  }, []);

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
    <Dialog open={open} onClose={handleClose} label="重新验证身份" initialFocus="input">
      <h3 className="k-dialog-title">重新验证身份</h3>
      <p className="k-dialog-message">
        执行敏感操作前需要确认是你本人；验证成功后 5 分钟内有效。
      </p>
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
        <form onSubmit={confirmTotp} className="k-stack">
          <Field label="6 位验证码">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
          </Field>
          <div className="k-dialog-actions">
            <Button onClick={handleClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "验证中…" : "确认"}
            </Button>
          </div>
        </form>
      ) : (
        <div className="k-dialog-actions">
          <Button onClick={handleClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={confirmPasskey} disabled={busy}>
            {busy ? "验证中…" : "使用通行密钥确认"}
          </Button>
        </div>
      )}

      {error && (
        <div className="k-empty k-error-state" role="alert">
          <p className="k-small k-danger-text">{error}</p>
        </div>
      )}
    </Dialog>
  );
}