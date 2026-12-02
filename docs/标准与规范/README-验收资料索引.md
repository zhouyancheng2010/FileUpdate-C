# FileUpdate C++ 标准与验收资料索引

本目录保留通用标准、模板和当前版本的验收/测试资料；旧版本资料已归档。

## 当前版本

| 文件 | 用途 |
|---|---|
| `docs/归档说明-1.0.20.md` | 1.0.20 归档结论、关键测试范围 |
| `docs/测试/五层回归矩阵与操作SOP.md` | 五层回归操作 SOP |
| `docs/测试/五层回归矩阵.xlsx` | 五层回归可填写矩阵 |
| `docs/在线升级方案与实施计划.md` | 在线升级方案 |

## 通用标准与模板

| 文件 | 用途 |
|---|---|
| `企业级项目研发、测试与验收标准规范-V1.0.0.md` | 通用标准 + 本项目落地要求 |
| `企业级项目需求与验收选择表-V1.0.0.xlsx` | 原始模板，保留不动 |

## 历史归档

旧版 1.0.8 / 1.0.13 验收资料已合并：

```text
docs/archive/FileUpdate-legacy-docs-20261203.zip
```

历史归档只用于追溯，不再作为当前版本验收依据。

## 当前结论

```text
FileUpdate C++ 1.0.20
代码提交：c27e539
发布形式：NSIS / MSI / 单文件便携 / 文件夹便携
安装位置：D:\Program Files\FileUpdate
数据目录：D:\Program Files\FileUpdate\data
发布状态：已发布
收尾依据：关键性测试完成，按约定归档
未纳入：24 小时稳定性、磁盘满、断网、嵌套损坏包、权限异常
```

## 签名说明

发布包使用自签名证书，安装包内置公钥证书并自动导入：

```text
MSI / NSIS：LocalMachine Root + TrustedPublisher
便携版：CurrentUser Root + TrustedPublisher
```

证书指纹：

```text
61901A0CA21455F60A7A188EEC1E9AB0757788D5
```
