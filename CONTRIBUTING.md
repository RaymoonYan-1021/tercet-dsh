# 参与开发

欢迎提 issue 和 PR，中文、英文都行。只有作者能直接改这个仓库，PR 由作者看过、同意以后才合并；不想等，可以 fork 或者整个复制走自己改。

## 提 issue

- 先看[使用说明](docs/使用说明.md)最后的“常见问题”。
- 报错请写上：Windows 版本、DeepSeek Harness 版本、插件版本（`package.json` 里的 `version`）、做了什么、看到什么。
- 「项目」页右上角的齿轮里能“复制最近的日志”。**贴出来之前看一眼**：密钥会抹掉，但任务内容、文件名、路径会留在里面。
- 安全问题不要发公开的 issue，见 [SECURITY.md](SECURITY.md)。

## 提 PR

1. 先读 [AGENTS.md](AGENTS.md)，再读 `docs/细则/` 里对应的那一份。
2. 大一点的改动先开 issue 商量。
3. 需要 Windows、Node.js 22 或更新、pnpm、git 2.43 或更新。

```powershell
pnpm install
pnpm run build
pnpm run test
```

4. `lib/` 是编译结果，和 `src/` 一起提交。
5. 改了用法就同步改文档；真的操作验证过的写进 `docs/验证.md`，没验证的也写明。
6. 提交里不要带真实的项目名、路径、账号、密钥。

用 AI 写的代码也欢迎，但请你自己看过、跑过。

提交的内容按本项目的 [MIT 许可](LICENSE)发布。
