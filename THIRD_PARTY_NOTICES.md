# 第三方组件与许可声明

本项目以 MIT 许可发布（见 LICENSE），并分发或依赖以下第三方组件。各组件版权归其各自作者所有。

## 运行时依赖（npm）

| 组件 | 版本 | 许可 | 用途 | 版权 |
| --- | --- | --- | --- | --- |
| express | 4.x | MIT | HTTP 服务框架 | Express 社区作者 |
| multer | 2.x | MIT | 上传解析 | Express 社区作者 |
| xlsx（SheetJS） | 0.20.3 | Apache-2.0 | Excel 导入/导出 | SheetJS LLC |

SheetJS 从官方 CDN 定版安装（`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`）；
npm 源上的 0.18.5 已无人维护，故不使用。安装依赖时需要能访问该 CDN。

## 随前端分发的组件

| 组件 | 许可 | 位置 | 说明 |
| --- | --- | --- | --- |
| PDF.js | Apache-2.0 | `web/vendor/pdfjs/` | 版权归 Mozilla Foundation。许可全文在该目录 `LICENSE`。 |

前端无外部字体、无 CDN 脚本、无付费图标库，全部本地化。

## 已移除的组件（重要）

**node-unrar-js**：上游内部版本曾用它解压 RAR 材料包。该 npm 包本身声明 MIT，
但其内嵌的 WASM 由 RARLAB 的 UnRAR C++ 源码经 Emscripten 编译而来，
底层组件许可与 MIT 不同，分发存在法律不确定性。

本开源版本**已整体移除**该依赖与解压链路：材料包仅支持 ZIP（仍保留文件头识别，仅用于给出明确的中文提示）。
恢复方式见 `server/lib/archive.mjs` 顶部注释，恢复前请先由法务确认该 WASM 的分发条件。

## 可选组件（未随仓库安装）

| 组件 | 许可 | 说明 |
| --- | --- | --- |
| cos-nodejs-sdk-v5 | ISC | 对象存储驱动，本仓库不安装；需要时自行 `npm i` 并在 `.env` 设 `STORAGE_DRIVER` |
| mysql2 | MIT | MySQL 驱动，保留代码分支但未纳入回归；本仓库不安装 |

## 外部服务（可选，均需自备凭据）

- 短信通道：调用公有云 SMS API（`SMS_ENDPOINT`），未配置时自动降级为站内催办。
- 上述服务均为通用公有云接口，不包含任何内部系统地址或私有接口。

## 示例数据

仓库内示例数据（seed / 夹具）中的单位名称、人名、电话、邮箱均为虚构占位内容，
与任何真实单位或个人无关。
