import React, { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@shared/ui/controls";
import { ToastProvider } from "@shared/ui/Toast";
import { ConfirmProvider } from "@shared/ui/ConfirmProvider";
import { NavigationGuardProvider } from "@shared/hooks/useLeaveGuard";
import { App } from "./App";
import "@shared/styles/tokens.css";
import "@shared/styles/base.css";
import "@shared/styles/components.css";
import "./styles.css";

/** 捕获懒加载与渲染异常；重试会重新加载页面及失败的懒加载模块。 */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error("编辑器渲染失败", error);
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="ed-gate" role="alert">
          <section className="k-card ed-gate-card">
            <h1>页面加载失败</h1>
            <p className="k-muted">界面暂时无法显示。你的本地草稿不会因此被清除，请重试。</p>
            <Button variant="primary" onClick={() => window.location.reload()}>
              重新加载
            </Button>
          </section>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Boundary>
      <ToastProvider>
        <ConfirmProvider>
          <NavigationGuardProvider>
            <App />
          </NavigationGuardProvider>
        </ConfirmProvider>
      </ToastProvider>
    </Boundary>
  </React.StrictMode>,
);