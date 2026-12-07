# 球场 · 模型策略竞技场

一个离线运行的浏览器球球对战项目。模型提交 JavaScript 策略后即可自动对战，也支持一位真人用鼠标和键盘加入比赛。

## 构建并开赛

需要 Node.js 20 或更新版本，以及命令行可运行的 Python 3。

```sh
npm ci
npm run build
npm test
```

用 Edge 或 Chrome 打开 `dist/球场-模型策略竞技场.html`。首次打开带有四个内置示例，可以直接点「开始系列赛」。构建后的 HTML 可离线运行，无需启动服务器或配置模型密钥。

在「加入选手」中选择策略文件和头像即可添加选手。原比赛的 10 套提交位于 [participants](participants)，对应的显示名、脚本和头像见 [参赛清单](participants/roster.json)。点「我也参赛」可加入真人选手，鼠标移动、空格分裂、W 吐球。

赛制设置可调整地图和时限，也可在比赛中切换复活。实时排名按当前总质量计算。支持全屏、拖拽、缩放、跟随选手和导出系列赛成绩。[游戏说明](docs/使用说明.txt)

## 源码结构

| 路径 | 内容 |
| --- | --- |
| [src](src) | 页面模板、对局逻辑、界面、渲染和策略执行器 |
| [scripts](scripts) | 单页构建、物理引擎适配和策略试跑 |
| [examples](examples) | 四份内置的示例策略 |
| [participants](participants) | 参赛提交的策略和对应头像 |
| [docs](docs) | 游戏说明和统一参赛提示词 |
| [vendor/MultiOgarII](vendor/MultiOgarII) | 构建物理引擎使用的上游源码与许可 |

策略在隔离的 QuickJS Worker 中运行。参赛文件须定义 `decide(state, memory)`，由游戏按固定频率传入视野信息，接受返回的移动目标和分裂、吐球操作。[参赛提示词与接口](docs/给参赛AI的提示词.txt)

本项目的物理部分改编自 [MultiOgarII](https://github.com/Megabyte918/MultiOgarII)，附有 [Apache 2.0 许可](vendor/MultiOgarII/LICENSE.txt)。构建产物包含上游物理源码的许可声明和 QuickJS 相关许可。
