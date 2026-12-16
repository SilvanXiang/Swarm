# Swarm 中文快速入门

本分支为 RC5 开发版。它保留了 RC4 按执行器调度的功能，并支持在同一台主机重启后恢复计算。

Swarm 把同一局域网上的设备组成一个临时计算集群。主机运行 Node.js 协调器，参与设备通过浏览器加入，Web Worker 执行你提供的计算模块。

## 1. 安装 SDK

主机需要 Node.js 22.18 或以上版本。在 SDK 仓库执行 `npm ci` 和 `npm run pack:sdk`。再到独立项目目录安装生成的本地包。

```sh
mkdir swarm-sum
cd swarm-sum
npm init -y
npm install /path/to/release-artifacts/computerization-swarm-0.2.0-rc5.dev.1.tgz
```

请将路径换成本地安装包的位置。访客通过 WebGPU 参与计算时，需使用设备信任的 HTTPS 地址。

## 2. 运行第一个任务

按[自定义任务教程](workload.md)创建 `cluster.mjs` 和 `sum-worker.mjs`，然后运行：

```sh
node cluster.mjs
```

主机打开终端输出的控制台地址。让第二台设备连到同一个 Wi-Fi，用相机扫描 **Join the cluster** 的二维码，或者打开二维码所对应的邀请链接。两台设备就绪后，在主机控制台选择任务并点击 **Start workload**。页面会显示接受的工作量和归约结果。

参与设备在页面点击 **Leave swarm** 可主动退出。已接受的结果会保留，未完成的租约会分配给仍在线的兼容设备。主机可停止当前运行并立即开始另一个任务。

## 3. 定义自己的任务

1. 把计算拆成独立、有编号、可重复执行的工作单元。
2. 在浏览器模块中接收参数和单元编号，返回二进制结果。
3. 在主机写一个工厂，为每次运行创建归约器。验证收到的字节，再合并结果。
4. 通过 `createCluster()` 注册任务。Swarm 会负责邀请、分派、监测和重试。

如果设备连不上，先确认它们能访问同一子网，检查主机防火墙是否允许监听端口，并确认 Wi-Fi 没有隔离客户端。断线时页面标注上一次收到的进度。保持原标签页打开即可自动重连。协调器正常关闭时，页面保留最后收到的结果。

## 执行器调度与主机恢复

调用 `cluster.start(kind, params, { mode: 'elastic', executorAware: true })`，让 CPU 和 WebGPU 分开估算速度、共用带宽估计。完成后可以在 `cluster.report().devices` 的 `executors` 字段中核对各自的贡献。通过 `workerAssets` 注册共享文件，使用 `workerAssetPath(bytes)` 获取按内容计算的访问路径。

主机控制台的 **Pause** 会暂停派发，已派出的任务仍可完成。选择 **Resume** 继续。使用 Node.js 时，对应操作是 `cluster.pause(id)` 和 `cluster.resume(id)`。

需要主机重启恢复时，在工作负载中实现 [CheckpointCodec](api.md#checkpoint-and-recovery)。`save()` 返回存放归并状态的字节数组列表，`restore(parts)` 将数据装回新实例。归并规则或编码变动时更新 `version`。

启动时在选项中加入 `checkpoint: { path: './state/run.swarm', everyMs: 15000 }` 可按进度定期保存。也可以在停止前调用 `await cluster.checkpoint(id, './state/run.swarm')`。主机重启后，注册原工作负载，调用 `await cluster.restore('./state/run.swarm')`，再让设备扫码加入新会话。恢复的进度包含在 `run.completed` 中，`run.restoredCost` 单独标明其中来自检查点的部分。需要继续定时保存时，在 `restore` 的第二个参数里再次传入保存选项。

[英文 README](../README.md) · [API Reference](api.md) · [架构](runtime.md)
