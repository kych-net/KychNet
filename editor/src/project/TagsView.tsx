import { useState } from "react";
import { api } from "@admin/api";
import { Button, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { useAction } from "../hooks";
import type { ProjectRefs, TagInfo } from "./types";
import { copyText, formatTime, shortOid } from "./types";

/** 标签：列表 / 新建（轻量或附注）/ 删除 / 按标签浏览。 */
export function TagsView({
  projectId,
  refs,
  currentRef,
  onSwitch,
  onChanged,
}: {
  projectId: string;
  refs: ProjectRefs;
  currentRef: string;
  onSwitch: (ref: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const ask = useConfirm();
  const { busy, act } = useAction();
  const [name, setName] = useState("");
  const [from, setFrom] = useState(currentRef);
  const [message, setMessage] = useState("");

  const create = () =>
    act(async () => {
      await api.createProjectTag(projectId, {
        name: name.trim(),
        ref: from,
        message: message.trim() || undefined,
      });
      setName("");
      setMessage("");
      onChanged();
    }, "标签已创建");

  const remove = async (tag: string) => {
    const ok = await ask(`确定删除标签 ${tag}？`, {
      title: "删除标签",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    await act(async () => {
      await api.deleteProjectTag(projectId, tag);
      onChanged();
    }, "标签已删除");
  };

  const columns: Column<TagInfo>[] = [
    {
      key: "name",
      head: "标签",
      render: (tag) => (
        <span className="k-row-tight">
          <code className="k-mono">{tag.name}</code>
          {tag.tag_oid && <Badge tone="accent">附注</Badge>}
          {currentRef === tag.name && <Badge tone="ok">当前</Badge>}
        </span>
      ),
    },
    { key: "oid", head: "指向", width: "84px", render: (tag) => <code className="k-mono">{shortOid(tag.oid)}</code> },
    {
      key: "meta",
      head: "说明 / 作者",
      render: (tag) => (
        <span className="k-small k-muted">
          {tag.message || "轻量标签"} · {tag.author_name} · {formatTime(tag.created_at)}
        </span>
      ),
    },
    {
      key: "actions",
      head: "操作",
      width: "190px",
      render: (tag) => (
        <span className="k-row-tight">
          <Button size="sm" variant="ghost" onClick={() => onSwitch(tag.name)} disabled={currentRef === tag.name}>浏览</Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyText(tag.oid)
                .then(() => toast("OID 已复制", "ok"))
                .catch((e) => toast(e instanceof Error ? e.message : String(e), "danger"));
            }}
          >
            复制
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void remove(tag.name)} disabled={busy}>删除</Button>
        </span>
      ),
    },
  ];

  return (
    <Card>
      <div className="k-section-head"><h2>标签 <Badge>{refs.tags.length}</Badge></h2></div>
      <div className="k-row ed-form-row">
        <Field label="标签名">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 v1.0.0" autoCapitalize="off" spellCheck={false} />
        </Field>
        <Field label="指向">
          <Select value={from} onChange={(e) => setFrom(e.target.value)}>
            {[...refs.branches, ...refs.tags.map((tag) => tag.name)].map((value) => (
              <option key={value} value={value}>{value}</option>
            ))}
            {!refs.branches.includes(currentRef) && !refs.tags.some((tag) => tag.name === currentRef) && (
              <option value={currentRef}>当前提交 {shortOid(currentRef)}</option>
            )}
          </Select>
        </Field>
        <Button variant="primary" onClick={() => void create()} disabled={busy || !name.trim()}>打标签</Button>
      </div>
      <Field label="附注说明（留空为轻量标签）">
        <Textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} placeholder="版本说明…" disabled={busy} />
      </Field>
      <DataTable columns={columns} rows={refs.tags} rowKey={(tag) => tag.name} empty="还没有标签。" />
    </Card>
  );
}