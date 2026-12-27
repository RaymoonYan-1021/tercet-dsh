# 第三方组件

本插件**运行时没有 npm 依赖**：只使用 Node.js 内置模块和 DeepSeek Harness 提供的服务。
安装插件不需要 `npm install`，包里的 `node_modules` 不会被带上。

## 随包分发的自有文件

| 文件 | 说明 |
|---|---|
| `lib/*.js` | 本插件编译后的后台代码（TypeScript 源码见 `src/`） |
| `client.js` | 本插件的网页端代码（纯 JavaScript，React 由 DSH 页面提供） |
| `presets/*.patch.yml` | 中控、分支、子 Agent 三个预设 |
| `assets/*.ps1` | 写回脚本、取视频画面的脚本 |
| `icon.svg` | 本插件图标 |

## 开发时用到的工具（不随包分发）

| 组件 | 许可证 | 用途 |
|---|---|---|
| TypeScript | Apache-2.0 | 编译 `src/` |
| Vitest | MIT | 自动测试 |
| React / React DOM（类型与测试渲染） | MIT | 网页端与测试 |

## DSH 提供的运行时

网页端 `require('react')` 用的是 DeepSeek Harness 页面里的 React 19，不另装、不打包。

## 图标和字体

界面里的图标都是自己画的，没有用图标库。插件不带、不安装任何字体，只用电脑上已有的。