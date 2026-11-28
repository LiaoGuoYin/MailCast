# AGENTS.md

本文件定义 AI 协作代理（Antigravity / Claude / Codex 等）在本仓库工作时必须遵守的工程规范。

## 1. 开工前必检远端主干与分叉状态（强制）

在开始任何代码修改、方案落地或提交前，**必须先检查当前分支与远端主干 `origin/main` 的关系**：

1. 先执行只读检查（若环境允许联网可先 `git fetch origin --prune`）：
   ```bash
   git status -sb
   git branch -vv
   git rev-list --left-right --count origin/main...HEAD
   git log --oneline HEAD..origin/main
   git log --oneline origin/main..HEAD
   ```
2. 若发现当前分支**落后于 `origin/main`**（behind > 0）或**已与 `origin/main` 分叉**（ahead > 0 且 behind > 0）：
   - 必须先通读 `HEAD..origin/main` 的新增提交与改动文件（重点关注 `migrations/` 编号、共享服务层 `src/services/`、鉴权与 `/mcp` 接口、前端页面结构及 `public/style.css` 视觉体系）。
   - **拿不准时立即停下向用户确认**：明确列出远端与本地的分叉位置、功能重叠点及建议的合入/变基策略，获得确认后再动手，严禁在旧基线上盲目开发或擅自覆盖远端改动。

## 2. 构建、安全与验证约束

- **前端无打包器编译**：`web/*.ts` 由 `tsc -p tsconfig.web.json` 按文件编译输出到 `public/*.js`（已加入 `.gitignore`，禁止把 `public/*.js` 提交入库）；`web/` 内部相对导入必须带 `.js` 后缀，类型导入使用 `import type`。
- **D1 迁移单调递增**：新增 SQL 迁移前先核对 `origin/main` 上 `migrations/` 的最新编号，避免迁移序号冲突。
- **前端安全红线**：
  - 邮件 HTML 预览 `iframe[sandbox]` 严禁添加 `allow-scripts`。
  - 若修改 `public/index.html` 中的内联主题初始化脚本，必须同步更新 `public/_headers` 中 `Content-Security-Policy` 对应的 `'sha256-...'` 哈希。
  - 切勿在测试、文档或代码中提交真实邮箱、API Key、Bot Token 或管理密码。
- **提交与推送策略**：
  - 提交前必须通过 `pnpm build && pnpm typecheck && pnpm test`。
  - 除非用户明确要求推送或部署，**默认只在本地 commit，不要执行 `git push` 或线上 `deploy`**。
