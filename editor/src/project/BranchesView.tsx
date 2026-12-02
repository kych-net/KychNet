import { useMemo, useState } from "react";
import { api, gitUrl, sshGitUrl } from "@admin/api";
import { Button, Checkbox, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { useAction } from "../hooks";
import { ServerDiffView } from "./DiffView";
import type { BranchCompare, Project, ProjectRefs } from "./types";
import { copyText, firstLine, formatTime, shortOid } from "./types";

/** 分支：列表 / 新建 / 比较 / 合并 / 重置 / 克隆地址。 */
export function BranchesView({
  project,
  refs,
  currentRef,
  onSwitch,
  onChanged,
}: {
  project: Project;
  refs: ProjectRefs;
  currentRef: string;
  onSwitch: (ref: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const ask = useConfirm();
  const { busy, act } = useAction();
  const [newName, setNewName] = useState("");
  const [newFrom, setNewFrom] = useState(currentRef);
  const [cmpSource, setCmpSource] = useState(currentRef);
  const [cmpTarget, setCmpTarget] = useState(refs.default_branch);
  const [compare, setCompare] = useState<BranchCompare | null>(null);
  const [mergeSource, setMergeSource] = useState(currentRef === refs.default_branch ? "" : currentRef);
  const [mergeTarget, setMergeTarget] = useState(refs.default_branch);
  const [mergeMessage, setMergeMessage] = useState("");
  const [resetCommit, setResetCommit] = useState("");
  const [resetForce, setResetForce] = useState(false);

  const refOptions = useMemo(
    () => [
      ...refs.branches.map((name) => ({ value: name, label: `分支 · ${name}` })),
      ...refs.tags.map((tag) => ({ value: tag.name, label: `标签 · ${tag.name}` })),
    ],
    [refs],
  );

  const create = () =>
    act(async () => {
      await api.createBranch(project.id, { name: newName.trim(), from: newFrom });
      const name = newName.trim();
      setNewName("");
      onChanged();
      onSwitch(name);
    }, "分支已创建");

  const remove = async (name: string) => {
    const ok = await ask(`确定删除分支 ${name}？此操作不可撤销。`, {
      title: "删除分支",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    await act(async () => {
      await api.deleteBranch(project.id, name);
      if (currentRef === name) onSwitch(refs.default_branch);
      onChanged();
    }, "分支已删除");
  };

  const doCompare = () =>
    act(async () => {
      const res = await api.compare(project.id, cmpSource, cmpTarget);
      setCompare(res.item);
    });

  const doMerge = () =>
    act(async () => {
      const res = await api.mergeProjectBranches(project.id, {
        source: mergeSource,
        target: mergeTarget,
        message: mergeMessage.trim() || undefined,
      });
      const item = res.item;
      toast(
        item.already_up_to_date
          ? "目标分支已包含来源分支的全部提交"
          : item.fast_forward
            ? "已快进合并"
            : `已生成合并提交 ${shortOid(item.commit)}`,
        "ok",
      );
      setMergeMessage("");
      onChanged();
    });

  const doReset = async () => {
    const ok = await ask("重置会移动分支指针，历史不会删除但工作区内容会变化。确定继续？", {
      title: `重置 ${currentRef}？`,
      confirmLabel: "重置",
      danger: true,
    });
    if (!ok) return;
    await act(async () => {
      await api.resetProjectBranch(project.id, {
        ref: currentRef,
        commit: resetCommit.trim(),
        force: resetForce,
      });
      setResetCommit("");
      setResetForce(false);
      onChanged();
    }, "分支已重置");
  };

  const copy = (value: string) => {
    void copyText(value)
      .then(() => toast("已复制到剪贴板", "ok"))
      .catch((e) => toast(e instanceof Error ? e.message : String(e), "danger"));
  };

  const https = gitUrl(project.slug);
  const ssh = sshGitUrl(project.slug);

  const columns: Column<string>[] = [
    {
      key: "name",
      head: "分支",
      render: (name) => (
        <span className="k-row-tight">
          <code className="k-mono">{name}</code>
          {name === refs.default_branch && <Badge tone="accent">默认</Badge>}
          {name === currentRef && <Badge tone="ok">当前</Badge>}
        </span>
      ),
    },
    {
      key: "actions",
      head: "操作",
      width: "150px",
      render: (name) => (
        <span className="k-row-tight">
          <Button size="sm" variant="ghost" onClick={() => onSwitch(name)} disabled={name === currentRef}>切换</Button>
          <Button size="sm" variant="ghost" onClick={() => void remove(name)} disabled={busy || name === refs.default_branch}>删除</Button>
        </span>
      ),
    },
  ];

  return (
    <div className="k-stack">
      <Card>
        <div className="k-section-head"><h2>新建分支</h2></div>
        <div className="k-row ed-form-row">
          <Field label="分支名">
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="如 feat/editor" autoCapitalize="off" spellCheck={false} />
          </Field>
          <Field label="来源引用">
            <Select value={newFrom} onChange={(e) => setNewFrom(e.target.value)}>
              {refOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              {!refOptions.some((option) => option.value === currentRef) && <option value={currentRef}>当前提交</option>}
            </Select>
          </Field>
          <Button variant="primary" disabled={busy || !newName.trim()} onClick={() => void create()}>创建</Button>
        </div>
      </Card>

      <Card>
        <div className="k-section-head">
          <h2>分支 <Badge>{refs.branches.length}</Badge></h2>
          {refs.head && (
            <Button size="sm" variant="ghost" onClick={() => copy(refs.head!)}>
              HEAD <code className="k-mono">{shortOid(refs.head)}</code>
            </Button>
          )}
        </div>
        <DataTable columns={columns} rows={refs.branches} rowKey={(name) => name} empty="还没有分支。" />
      </Card>

      <Card>
        <div className="k-section-head"><h2>版本比较</h2></div>
        <div className="k-row ed-form-row">
          <Field label="来源">
            <Select value={cmpSource} onChange={(e) => setCmpSource(e.target.value)}>
              {refOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
          <Field label="目标">
            <Select value={cmpTarget} onChange={(e) => setCmpTarget(e.target.value)}>
              {refOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
          <Button onClick={() => void doCompare()} disabled={busy}>比较</Button>
        </div>
      </Card>

      <Card>
        <div className="k-section-head"><h2>合并分支</h2></div>
        <div className="k-row ed-form-row">
          <Field label="来源分支">
            <Select value={mergeSource} onChange={(e) => setMergeSource(e.target.value)}>
              <option value="">选择来源分支</option>
              {refs.branches.map((name) => <option key={name} value={name}>{name}</option>)}
            </Select>
          </Field>
          <Field label="目标分支">
            <Select value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)}>
              {refs.branches.map((name) => <option key={name} value={name}>{name}</option>)}
            </Select>
          </Field>
        </div>
        <Field label="合并说明（可留空）" hint="能快进就只移动 ref；不能快进时按文件三方合并，冲突会拒绝而不是覆盖。">
          <Input value={mergeMessage} onChange={(e) => setMergeMessage(e.target.value)} placeholder="合并提交说明" disabled={busy} />
        </Field>
        <div className="k-row-tight">
          <Button variant="primary" disabled={busy || !mergeSource || mergeSource === mergeTarget} onClick={() => void doMerge()}>合并</Button>
        </div>
      </Card>

      <Card>
        <div className="k-section-head"><h2 className="k-danger-text">重置当前分支</h2></div>
        <div className="k-row ed-form-row">
          <Field label={`目标 commit OID / 分支 / 标签（当前 ${currentRef}）`}>
            <Input value={resetCommit} onChange={(e) => setResetCommit(e.target.value)} placeholder="重置目标" autoCapitalize="off" spellCheck={false} />
          </Field>
          <Button variant="danger" onClick={() => void doReset()} disabled={busy || !resetCommit.trim()}>重置</Button>
        </div>
        <Checkbox label="强制重置到当前历史之外的提交" checked={resetForce} onChange={(e) => setResetForce(e.target.checked)} />
        <p className="k-small k-muted">只移动分支指针，不删除任何提交对象；默认只允许退回当前分支已有的提交。</p>
      </Card>

      <Card>
        <div className="k-section-head"><h2>克隆地址</h2></div>
        <div className="k-row-tight ed-copy-row"><code className="k-mono k-truncate k-grow">{https}</code><Button size="sm" variant="ghost" onClick={() => copy(https)}>复制</Button></div>
        <div className="k-row-tight ed-copy-row"><code className="k-mono k-truncate k-grow">{ssh}</code><Button size="sm" variant="ghost" onClick={() => copy(ssh)}>复制</Button></div>
        <p className="k-small k-muted">推送需要 Git 令牌或已登录会话；令牌在管理端「用户设置」里创建。</p>
      </Card>

      <Dialog open={!!compare} onClose={() => setCompare(null)} label="版本比较结果" wide>
        <h3 className="k-dialog-title">
          <code className="k-mono">{cmpSource}</code> → <code className="k-mono">{cmpTarget}</code>
        </h3>
        {compare && (
          <>
            <p className="k-small k-muted">
              合并基点 {compare.merge_base ? shortOid(compare.merge_base) : "无"} · 领先 {compare.commits.length} 个提交
            </p>
            {compare.commits.length > 0 && (
              <DataTable
                columns={[
                  { key: "oid", head: "提交", width: "84px", render: (c) => <code className="k-mono">{shortOid(c.oid)}</code> },
                  { key: "msg", head: "说明", render: (c) => firstLine(c.message) },
                  { key: "time", head: "时间", width: "150px", render: (c) => <span className="k-small k-muted">{formatTime(c.committed_at)}</span> },
                ]}
                rows={compare.commits.slice(0, 20)}
                rowKey={(c) => c.oid}
              />
            )}
            <ServerDiffView files={compare.files} />
          </>
        )}
        <div className="k-dialog-actions">
          <Button onClick={() => setCompare(null)}>关闭</Button>
        </div>
      </Dialog>
    </div>
  );
}