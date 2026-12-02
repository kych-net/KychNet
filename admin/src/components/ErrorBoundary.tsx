import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@shared/ui/controls";
import { Card } from "@shared/ui/surfaces";

/** 捕获懒加载与渲染异常；重试会重新加载页面及失败的懒加载模块。 */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("界面渲染失败", error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return (
        <div
          style={{
            minHeight: "100dvh",
            display: "grid",
            placeItems: "center",
            padding: "var(--k-space-4)",
          }}
        >
          <div style={{ width: "min(420px, 100%)" }}>
            <Card>
              <div className="k-empty k-error-state" role="alert">
                <strong className="k-danger-text">页面加载失败</strong>
                <p className="k-muted k-small">
                  界面暂时无法显示。你的本地草稿不会因此被清除，请重试。
                </p>
                <Button variant="primary" onClick={() => window.location.reload()}>
                  重新加载
                </Button>
              </div>
            </Card>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
