import { Component, type ErrorInfo, type ReactNode } from "react";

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
        <div className="splash error-boundary" role="alert">
          <h1>页面加载失败</h1>
          <p>界面暂时无法显示。你的本地草稿不会因此被清除，请重试。</p>
          <button type="button" className="btn btn-accent" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
