import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Dialog } from "./Dialog";
import { Button, Input } from "./controls";

type ConfirmOptions = {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
};

type PromptOptions = {
  title?: string;
  label?: string;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  validate?: (value: string) => string | null;
};

type ConfirmRequest = { kind: "confirm"; message: string; options: ConfirmOptions; resolve: (ok: boolean) => void };
type PromptRequest = { kind: "prompt"; message: string; options: PromptOptions; resolve: (value: string | null) => void };
type Request = ConfirmRequest | PromptRequest;

type Ask = (message: string, options?: ConfirmOptions) => Promise<boolean>;
type AskPrompt = (message: string, options?: PromptOptions) => Promise<string | null>;

const ConfirmContext = createContext<Ask | null>(null);
const PromptContext = createContext<AskPrompt | null>(null);

export function useConfirm(): Ask {
  const ask = useContext(ConfirmContext);
  if (!ask) throw new Error("useConfirm 必须在 ConfirmProvider 内");
  return ask;
}

export function usePrompt(): AskPrompt {
  const ask = useContext(PromptContext);
  if (!ask) throw new Error("usePrompt 必须在 ConfirmProvider 内");
  return ask;
}

/** 全局确认/输入弹窗 v2：并发请求按取消结算，避免 Promise 悬挂卡死 busy。 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null);
  const requestRef = useRef<Request | null>(null);
  const [value, setValue] = useState("");
  const [fieldError, setFieldError] = useState("");

  const supersede = useCallback(() => {
    const previous = requestRef.current;
    if (!previous) return;
    requestRef.current = null;
    if (previous.kind === "confirm") previous.resolve(false);
    else previous.resolve(null);
  }, []);

  const ask = useCallback<Ask>((message, options = {}) => {
    return new Promise<boolean>((resolve) => {
      supersede();
      const next: ConfirmRequest = { kind: "confirm", message, options, resolve };
      requestRef.current = next;
      setFieldError("");
      setRequest(next);
    });
  }, [supersede]);

  const askPrompt = useCallback<AskPrompt>((message, options = {}) => {
    return new Promise<string | null>((resolve) => {
      supersede();
      const next: PromptRequest = { kind: "prompt", message, options, resolve };
      requestRef.current = next;
      setValue(options.initial ?? "");
      setFieldError("");
      setRequest(next);
    });
  }, [supersede]);

  const settleConfirm = useCallback((ok: boolean) => {
    const current = requestRef.current;
    requestRef.current = null;
    setRequest(null);
    if (current?.kind === "confirm") current.resolve(ok);
  }, []);

  const cancelPrompt = useCallback(() => {
    const current = requestRef.current;
    requestRef.current = null;
    setRequest(null);
    if (current?.kind === "prompt") current.resolve(null);
  }, []);

  const submitPrompt = useCallback(() => {
    const current = requestRef.current;
    if (!current || current.kind !== "prompt") return;
    const message = current.options.validate?.(value) ?? null;
    if (message) {
      setFieldError(message);
      return;
    }
    requestRef.current = null;
    setRequest(null);
    current.resolve(value);
  }, [value]);

  return (
    <ConfirmContext.Provider value={ask}>
      <PromptContext.Provider value={askPrompt}>
        {children}
        {request && request.kind === "confirm" && (
          <Dialog
            open
            onClose={() => settleConfirm(false)}
            label={request.options.title ?? "请确认"}
            initialFocus={request.options.danger ? "button.k-btn-outline" : "button.k-btn-primary"}
          >
            <h3 className="k-dialog-title">{request.options.title ?? "请确认"}</h3>
            <p className="k-dialog-message">{request.message}</p>
            <div className="k-dialog-actions">
              <Button onClick={() => settleConfirm(false)}>{request.options.cancelLabel ?? "取消"}</Button>
              <Button
                variant={request.options.danger ? "danger" : "primary"}
                onClick={() => settleConfirm(true)}
              >
                {request.options.confirmLabel ?? "确定"}
              </Button>
            </div>
          </Dialog>
        )}
        {request && request.kind === "prompt" && (
          <Dialog open onClose={cancelPrompt} label={request.options.title ?? "请输入"} initialFocus="input">
            <form
              className="k-stack"
              onSubmit={(event) => {
                event.preventDefault();
                submitPrompt();
              }}
            >
              <h3 className="k-dialog-title">{request.options.title ?? "请输入"}</h3>
              <p className="k-dialog-message">{request.message}</p>
              <label className="k-field">
                <span className="k-field-label">{request.options.label ?? "输入"}</span>
                <Input
                  value={value}
                  placeholder={request.options.placeholder}
                  aria-invalid={fieldError ? true : undefined}
                  onChange={(event) => {
                    setValue(event.target.value);
                    if (fieldError) setFieldError("");
                  }}
                />
                {fieldError && <span className="k-field-hint k-danger-text">{fieldError}</span>}
              </label>
              <div className="k-dialog-actions">
                <Button onClick={cancelPrompt}>{request.options.cancelLabel ?? "取消"}</Button>
                <Button variant="primary" type="submit">{request.options.confirmLabel ?? "确定"}</Button>
              </div>
            </form>
          </Dialog>
        )}
      </PromptContext.Provider>
    </ConfirmContext.Provider>
  );
}