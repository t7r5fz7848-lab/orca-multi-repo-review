# Multi-Repo Review

Multi-Repo Review 是一个面向 Orca 桌面端的多仓库 Source Control 插件（`multi-repo-review`）。它把工作区下的多个 Git 仓库汇总到一个侧栏面板中，提供类似 IDEA 的 Changelist、选择性提交、提交记录浏览，以及面向 diff 的审查编辑器。

> 状态：`0.1.0`，开发中。需要 Orca 桌面端 `>= 1.4.248`。

## 功能

### 改动（Changes）

- 自动扫描当前工作区下的 Git 仓库（最高 80 个、深度 5）
- 按 Changelist 分组，支持拖拽归类、活动 Changelist、分组内暂存/提交
- 按仓库/目录树展示，支持关键词过滤（空格分隔多关键词）和 stage 过滤
- 区分已暂存/未暂存/部分暂存，显示 `+/-` 行数统计
- 文件操作：暂存、取消暂存、丢弃、查看单文件历史
- 批量操作：多选后暂存/取消暂存/丢弃/提交
- 同步：`fetch`、`pull --ff-only`、`push`，显示 ahead/behind 数量
- 选择性提交：
  - 支持跨仓库、文件/目录、未跟踪文件
  - 支持 `amend`
  - 部分暂存文件只提交已暂存内容，未暂存改动保留在工作区
  - 自动拒绝包含未解决冲突文件的提交
  - 正确支持 rename（含部分暂存 rename）的提交/取消暂存/丢弃

### 提交记录（History）

- 按仓库查看提交历史，分页加载（每页 50，最多 200）
- 按提交信息、作者、文件路径过滤（字面量匹配，大小写不敏感）
- 提交详情与改动文件列表，点击文件打开 diff
- 支持 Revert、Cherry-pick、Reset 到指定提交（soft/mixed/hard）、撤销上次提交（soft）
- 文件行「历史」可直接跳转到该文件的提交记录

### 仓库（Repositories）

- 查看分支、upstream、ahead/behind
- 新建/切换分支
- Stash 保存与 Pop
- 检测进行中的 merge / rebase / cherry-pick / revert，并支持中止
- 冲突文件列表，支持打开冲突 Diff 或编辑源文件

### Diff 编辑器（.reviewdiff）

- 统一 / 左右分栏视图
- 全部 / 已暂存 / 未暂存范围切换
- 忽略空白改动（`git diff -w`）
- 上下文行数 3 / 10 / 30 切换
- 文件内搜索、匹配计数、上下跳转
- 文件前后导航、改动块导航
- 自动换行、Orca 主题适配
- 「编辑源文件」在 Orca 原生编辑器中打开真实文件
- 固定预览路径复用 diff 标签页

## 安装与本地开发

要求：已安装 Orca 桌面端（支持 isolated frame）和 `git`。

```bash
git clone <repo-url>
cd orca-multi-repo-review
orca plugin dev load .
```

若 Orca 提示需要审批，按提示执行：

```bash
orca plugin dev load . --approve <fingerprint>
```

修改 TypeScript 编辑器代码前生成类型声明：

```bash
orca plugin types .
orca plugin check .
```

检查插件并截图：

```bash
orca plugin check . --json
orca plugin shot local.multi-repo-review --out /tmp/panel.png
```

## 已知限制

- 仅支持本地聚焦工作区，不支持 remote workspace
- 浏览器客户端不可用（custom editor 使用 `frame: isolated`，仅桌面端支持）
- Diff 预览写入 `<workspace>/.review-tmp/review-preview.reviewdiff`，并自动追加到仓库的 `.git/info/exclude`（兼容 linked worktree）；固定文件名用于复用 diff 标签，因此不能同时并排打开两个 diff
- 仓库扫描上限 80 个、深度 5；diff 截断约 400K 字符；源码截断约 600K 字符或 2MB 文件
- merge / rebase / cherry-pick / revert 产生冲突时，需要在「仓库」页或命令行确认解决/中止
- `pull` 使用 `--ff-only`，`push` 不带 force；不会执行破坏性远端操作

## 项目结构

```text
.
├── orca-plugin.json        # 插件 manifest（panel + custom editor）
├── worker/main.mjs         # trusted-worker：所有 git 读写操作与状态聚合
├── panel/index.html        # 侧栏面板：改动 / 提交记录 / 仓库
├── editor/main.ts          # .reviewdiff diff 编辑器
└── tsconfig.json
```

`.orca/` 为 Orca 本地生成的类型与截图目录，已在 `.gitignore` 中忽略。

## License

[MIT](./LICENSE)
