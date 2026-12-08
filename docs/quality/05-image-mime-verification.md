# 图片 MIME 核查结论（batch-3 item 2）：无需改动

> 问题（Phase A KNOW-024）：connector `files/parse.py` 的 MIME 白名单无
> png/jpeg（400 `Unsupported file type`），与"RAG 检索 image 已实现"疑似矛盾。

## 核查（只读追踪，不改码）

- console 上传侧接受图片：`attachments.ts` ACCEPT_MAP 含 `image/png` 等。
- gateway 知识库侧：`knowledge.ts:254` 按 kind 分流，
  `kind === 'image'` 走**标题/增强管线**（captionStatus/captionError 字段），
  读取的是 MinIO 原始字节（`documents.ts:224` "image captioning reads originals"），
  **不经过 connector `/files/parse`**。
- connector `/files/parse` 只服务：CSV/XLSX 解析、文档 engines（含 OCR）、
  agent 会话附件的表格 sheet 提取（`agent-files.ts:258`）。图片在 agent 侧
  走 vision 内联（`attachment-vision-hint`），不需要 parse。
- 因此 connector 对 png 返回 400 是**按设计的**：parse 管线无图片分支，
  图片检索由 caption+引用链覆盖。

## 结论

- connector 白名单**不加**图片类型（避免把二进制图片塞进 docling/pypdf 解析路径，
  无收益且扩攻击面）。
- 若未来需要"图片内容可检索"超出 caption 范围，应走 gateway 增强管线
  （OCR/视觉摘要），另立提案，不属本次 batch。
