import type { Content } from "../../api";
import { RevisionPanel } from "../../components/RevisionPanel";

type Props = {
  message: string;
  onMessageChange: (value: string) => void;
  busy: boolean;
  contentId: string | null;
  historyKey: number;
  beforeRevert: () => Promise<boolean>;
  onReverted: (item: Content) => void;
};

/** 右栏 Git 区域：提交说明 + 保存入口 + 版本历史 / 对比 / 快照 / 回滚。 */
export function GitPanel({
  message,
  onMessageChange,
  busy,
  contentId,
  historyKey,
  beforeRevert,
  onReverted,
}: Props) {
  return (
    <aside
      className="contents-aux"
      id="contents-panel-git"
      role="tabpanel"
      aria-labelledby="contents-tab-git"
      tabIndex={0}
    >
      {/* 内容页的所有 Git 操作集中在这一栏：提交说明 + 版本历史 / 对比 / 快照 / 回滚。
          输入框用 form 属性关联回编辑器表单，按 Enter 与表单内的行为保持一致。 */}
      <div className="contents-git">
        <div className="contents-git-head">
          <div>
            <span className="contents-tree-kicker">GIT</span>
            <strong>Git</strong>
          </div>
          <span className="contents-git-badge">版本与提交</span>
        </div>
        <div className="contents-git-commit">
          <label htmlFor="content-commit-message">
            版本说明
            <input
              id="content-commit-message"
              form="content-editor-form"
              value={message}
              onChange={(e) => onMessageChange(e.target.value)}
              placeholder="可选，保存时记入版本历史"
            />
          </label>
          <p className="hint">
            填写说明后点「保存并提交」，说明随新版本一起记录；正文或格式没有变化则不会产生新版本。
          </p>
          {/* 与左栏「保存」共用同一个表单：窄屏 Git 标签下编辑器表单是隐藏的，
              formNoValidate 绕开浏览器对隐藏必填项的拦截，保证这里也能提交。 */}
          <button
            type="submit"
            form="content-editor-form"
            formNoValidate
            disabled={busy}
            className="contents-git-save"
          >
            {busy ? "保存中…" : "保存并提交"}
          </button>
        </div>
        <RevisionPanel
          contentId={contentId}
          refreshKey={historyKey}
          beforeRevert={beforeRevert}
          onReverted={onReverted}
        />
      </div>
    </aside>
  );
}