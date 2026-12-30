<div align="center">

<img src="icon.svg" width="72" alt="">

# Tercet

**把 DeepSeek Harness 桌面版变成三栏的项目工作台**

一个中控负责拆活、派活，几个分支各自在独立的代码副本里同时干，你看过改动、点了头，才写进项目。

[English](README.en.md) · [使用说明](docs/使用说明.md) · [更新记录](CHANGELOG.md) · [参与开发](CONTRIBUTING.md)

![License](https://img.shields.io/badge/license-MIT-black) ![Platform](https://img.shields.io/badge/platform-Windows-black) ![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.4.0--rc.1%2B-black)

</div>

![在分支里派三个子 Agent 做网页，再说一句换成深色](docs/images/demo.webp)

<sub>演示：界面是真的，网页和回答是准备好的示例。</sub>

> 第三方插件，和 DeepSeek 官方无关。只支持 Windows。

## 它解决什么

一个对话越聊越长，会变慢、变乱，几件事还会混在一起。Tercet 把活拆开：

- **左边是项目。** 每个项目有自己的对话、分支和记忆，互不串。
- **中间是中控。** 你说要做什么，它拆成几件事、开好分支；它自己不干活，也不复述。
- **右边是分支。** 每个分支只干一件事，在自己的 git 副本里改，不碰你的项目。点进去就能直接跟它说话。

![三栏：左边项目，中间中控，右边分支](docs/images/overview.jpg)

## 一句话，拆成几个分支

把要做的事一股脑说给中控就行，不用自己分，也不用排先后：

> 首页加上深色模式；登录页没填手机号会报错，修一下；再查查订单列表为什么越来越慢。

**中控来拆：**

- **一件事一个分支。** 上面三件互不相干，就开三个，同时干。小事只开一个，不硬拆。
- **该排先后的排先后。** 要等另一件的结果，就排在它后面；两个分支写的是同一个文件，插件自己把后开的排在后面，不用谁判断。
- **已经有分支在管的，交给原来那个。** 过一会儿你说“深色的按钮太暗了”，它转给做深色模式的那个，不另开新的。
- **问一句就能答的，当场答。** 不为一个问题开分支。
- **想先看看再动手，就说“先给我看方案”。** 它把打算开的分支列出来，你点了“开始”才开。

想自己定，直接说“开三个分支：新官网、登录页、上线方案”。

**每个分支开工时都有：**

- **一份任务书：** 要什么结果、你的原话、哪些不能动、怎样算做完。
- **自己的对话：** 只装这一件事，别的事不会把它带乱。
- **自己的 git 副本：** 几个分支同时改也不打架，更碰不到你的项目。
- **同一套规矩：** 项目的目标、指令和记忆，说一次，每个分支都照着做。

**然后你来管：** 点进哪个分支，就直接跟哪个说话，补要求、改方向、叫停都行。右栏按“待你审阅、等你确认、正在做、空闲、已完成”分好组，一眼看到谁在等你。做完的先看改动，点「写回到项目」才算数；几个分支改了同一个文件：真改到一起时两边当场知道对方改了什么；一个写回了，正在干的别的分支下一步就知道；写回时不同地方的改动自动合好，合出来的那一版会让分支再核对一轮。

<sub>“一个对话统筹、一件事一条线”的思路参考了 [Claude Code 的 Projects](https://code.claude.com/docs/en/claude-projects)。Tercet 是为 DeepSeek Harness 单独做的，和 Anthropic 无关。</sub>

## 能做什么

| | |
|---|---|
| **看过才写回**<br>改了哪几行看得清清楚楚；写回前自动备份，写完还能撤销。<br><br>![看改动](docs/images/review-changes.jpg) | **做出来的东西当场看**<br>网页、图片、视频、PDF 在大页面里打开，左边看，右边接着说。<br><br>![网页](docs/images/web-page.jpg) |
| **应用内文档**<br>边写边看，点哪改哪；表格、图表直接改，能导出 Word、PDF、Markdown、HTML。<br><br>![文档和图表](docs/images/document-chart.jpg) | **项目记忆**<br>规矩说一次，以后每个分支都照着做。<br><br>![项目记忆](docs/images/memory.jpg) |
| **要紧的事先问你**<br>删分支、写回、加预算、改规矩这几样，你点了卡片才办。<br><br>![确认卡片](docs/images/confirm-card.jpg) | **按项目管理**<br>已有文件夹、GitHub 仓库、空文件夹都能建成项目。<br><br>![项目页](docs/images/projects.jpg) |

另外还有：一个分支派几个子 Agent 一起干；分支之间互相问情况；每个分支单独设预算、看用量；退回上一版；让分支看动图和视频；猜你的下一句。全部用法见[使用说明](docs/使用说明.md)。

## 安装

需要：

- Windows，[DeepSeek Harness 桌面版](https://github.com/deepseek-ai/deepseek-harness) 0.4.0-rc.1 或更新，更旧的版本请先升级
- [git](https://git-scm.com/download/win) 2.43 或更新

步骤：

1. 下载这个仓库，放到一个以后不会动的位置，不要放桌面、临时文件夹或同步网盘。用命令：`git clone https://github.com/RaymoonYan-1021/tercet-dsh.git`；或者点页面上的 **Code → Download ZIP** 再解压（以后更新要重新下载）。
2. 打开过一次 DeepSeek Harness 以后，**完全退出**它（右下角托盘图标右键退出，只关窗口不算）。
3. 双击 **`一键安装.cmd`**，看到「装好了」。
4. 打开 DeepSeek Harness，左栏多了一个「项目」。

不用 `npm install`，运行时没有任何 npm 依赖。DeepSeek Harness 直接读这个文件夹：以后更新只要 `git pull`，再完全退出、重新打开；文件夹移动或改名以后，再双击一次 `一键安装.cmd`。

<details>
<summary>用命令装</summary>

```powershell
dsh plugin --profile desktop add "<插件文件夹>"
```

</details>

### 打不开、一片空白、点了没反应？

插件有一道「界面的门」，用来挡住分支的命令冒充你点界面，极少数情况下会把你自己也挡住。双击插件文件夹里的 **`关掉界面的门.cmd`**，再完全退出、重新打开。好了就先这样用，并[提一个 issue](https://github.com/RaymoonYan-1021/tercet-dsh/issues)；还是不行就和它无关，双击 `打开界面的门.cmd` 开回来。

## 开始用

1. 左栏点「项目」→「新建项目」，选一个文件夹。
2. 对中间的中控说要做什么，例如「首页加上深色模式，修好登录页报错」。
3. 右栏点进分支，看它做到哪了，随时插话。
4. 做完点「先看改动」，满意了点「写回到项目」。

## 安全和隐私

- **不联网、不收集。** 插件只和本机的 DeepSeek Harness 说话，没有任何统计或上报。模型请求由 DeepSeek Harness 自己发；“猜下一句”、新项目先看一遍这类小功能会多用一点额度，能在项目设置里关掉猜下一句。
- **分支碰不到你的项目。** 每个分支只能写自己的副本；写回只有你点了才发生，写之前先备份。
- **命令只认你亲手打的字。** 网页、文件、别的分支里夹带的要求，都不当命令。
- **存登录和密钥的文件不给分支读。** 走工具读的全部拦下；**走命令绕着读的拦不全**，这是沙箱只拦写、不拦读带来的，处理敏感内容时请留意。
- 日志只存在你电脑上，写之前会抹掉密钥，但会包含任务内容，发给别人之前看一眼。

边界和已知的不足写在 [SECURITY.md](SECURITY.md)。

## 开发

```powershell
pnpm install
pnpm run build   # 编译 src → lib
pnpm run test    # 全部测试，几分钟；用临时数据目录，不碰你的 DeepSeek Harness
```

`lib/` 是编译结果，DeepSeek Harness 直接读它，所以要一起提交。先读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [AGENTS.md](AGENTS.md)；用 AI 改代码的，让它先读 AGENTS.md。

## 改用和参与

- **随便用、随便改。** 可以 fork，也可以整个复制走自己改、自己发布，保留 [LICENSE](LICENSE) 里的许可声明就行。
- **想把改动放回这里，请提 PR。** 只有作者能直接改这个仓库，PR 由作者看过、同意以后才合并。

## 许可

[MIT](LICENSE)。第三方组件见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

DeepSeek 和 DeepSeek Harness 是其各自所有者的商标，这里只用来说明本插件配合什么软件使用。
