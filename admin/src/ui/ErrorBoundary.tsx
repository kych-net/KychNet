import { Component, type ReactNode } from "react";
import { Btn } from "./primitives";

type State = { error: Error | null };

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };
  static getDerivedStateFromError(error: Error): State { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div style={{ display: "grid", placeItems: "center", minHeight: "100dvh", padding: 24 }}>
          <div className="card" style={{ maxWidth: 420 }}>
            <h2 className="card-title">出错了</h2>
            <p style={{ color: "var(--muted)", fontSize: 13 }}>{this.state.error.message}</p>
            <Btn onClick={() => location.reload()}>刷新页面</Btn>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
