---
name: chamber-doc
description: Maintain dsh-chamber documentation. Use for changes to design, progress, checklists, READMEs, bilingual pairs, or generated documentation.
---

# 维护 dsh-chamber 文档

按文档模型确定事实的归属。查找重复内容或旧名称时，用 `rg -n -F '<特征短语>' docs packages` 定位现有来源及引用。 [文档标准](../../../docs/AGENTS.md) · [文档索引](../../../docs/INDEX.md)

## 工作方法

1. **先改事实来源。** 契约写所属设计，阶段操作写清单，计划按进度规则归位。生成视图先改源数据，通过 `node scripts/upstream/registry/registry-views.mjs --write` 更新 registry 生成块，再同步引用页。
2. **同步入口和锚点。** 新增、移动或改名时检查相应索引及全仓引用。相对链接使用 GitHub 标题锚点或显式 ID。
3. **同步双语。** 同批更新语对的结构与译义，再用 `pnpm run verify:i18n -- --write` 重录。它会重写整份记录，并行编辑时由协调者统一执行。

## 验证与交付

按文档变更流程检查链接、生成块和适用的双语记录。文档中的命令、默认值、错误文案和译义对照源码人工核实。说明改动的事实来源、同步的入口及实际检查结果。 [文档验证流程](../../../docs/AGENTS.md#5-文档变更流程)
